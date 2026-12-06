const express = require("express");
const router = express.Router();
const { db } = require("../config/firebase");
const { FieldValue } = require("firebase-admin/firestore");
const { authenticateToken } = require("../middlewares/auth");
const { getRandomProblemId } = require("../services/problemCache");

let redisClient = null;
try {
  redisClient = require("../redis/client");
} catch (_) {}

// Crockford's Base32 — 32 uppercase characters with zero visual ambiguity (no O, 0, I, 1, L)
const CROCKFORD_CHARS = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

function generateRoomCode() {
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += CROCKFORD_CHARS.charAt(Math.floor(Math.random() * CROCKFORD_CHARS.length));
  }
  return code;
}

/**
 * Generates a unique Crockford Base32 room code, checking Redis (or Firestore fallback).
 * @returns {Promise<string|null>}
 */
async function generateUniqueRoomCode() {
  for (let attempts = 0; attempts < 10; attempts++) {
    const code = generateRoomCode();
    if (redisClient) {
      const existing = await redisClient.get(`room_code:${code}`).catch(() => null);
      if (!existing) return code;
    } else {
      const querySnap = await db.collection("rooms")
        .where("roomCode", "==", code)
        .limit(1)
        .get();
      if (querySnap.empty) return code;
    }
  }
  return null;
}

/**
 * POST /api/rooms/create
 * Creates a new private duel room with a random problem, unique roomCode, ready states, and "waiting" status.
 * Requires Authentication.
 */
router.post("/create", authenticateToken, async (req, res) => {
  const hostId = req.user.uid;
  if (!hostId) {
    return res.status(400).json({ error: "Host ID not found in token" });
  }

  const idempotencyKey = req.body?.idempotencyKey || req.headers["x-idempotency-key"];

  try {
    // Idempotency check for player-initiated private room creation
    if (idempotencyKey) {
      const redisKey = `client_room_attempt:${hostId}:${idempotencyKey}`;
      if (redisClient) {
        const cached = await redisClient.get(redisKey).catch(() => null);
        if (cached) {
          console.log(`[POST /api/rooms/create] Idempotent hit (Redis): key=${redisKey}`);
          return res.status(200).json(JSON.parse(cached));
        }
      }
      const attemptDocId = `${hostId}_${idempotencyKey}`;
      const snap = await db.collection("clientRoomAttempts").doc(attemptDocId).get().catch(() => null);
      if (snap && snap.exists) {
        const data = snap.data();
        if (redisClient) {
          await redisClient.set(redisKey, JSON.stringify({ roomId: data.roomId, roomCode: data.roomCode }), "EX", 300).catch(() => {});
        }
        console.log(`[POST /api/rooms/create] Idempotent hit (Firestore): attempt=${attemptDocId}`);
        return res.status(200).json({ roomId: data.roomId, roomCode: data.roomCode });
      }
    }
    // 1. Generate a unique Crockford Base32 roomCode (problemId is assigned lazily on match start)
    const roomCode = await generateUniqueRoomCode();
    if (!roomCode) {
      console.error("[POST /api/rooms/create] Collision threshold exceeded generating unique roomCode");
      return res.status(500).json({ error: "Failed to generate a unique room code" });
    }

    // 2. Construct the waiting room document (no problemId yet — anti-cheat & zero wasted problem rolls)
    const roomDoc = {
      roomCode,
      creatorId: hostId,
      problemId: null,
      status: "waiting",
      matchId: null,        // populated when match completes
      startedAt: null,
      completedAt: null,
      createdAt: FieldValue.serverTimestamp(),
      participants: {
        [hostId]: {
          userId: hostId,
          ready: false,
          score: 0,
          testCasesPassed: 0,
          progress: 0,
          solved: false,
          bestCode: ""
        }
      }
    };

    const docRef = await db.collection("rooms").add(roomDoc);

    // Cache roomCode -> roomId mapping in Redis with 5-minute TTL for O(1) resolution
    if (redisClient) {
      await redisClient.set(`room_code:${roomCode}`, docRef.id, "EX", 300).catch(() => {});
    }
    console.log(`[POST /api/rooms/create] Created lazy room document ${docRef.id} with code ${roomCode}`);

    if (idempotencyKey) {
      const payload = { roomId: docRef.id, roomCode };
      if (redisClient) {
        await redisClient.set(`client_room_attempt:${hostId}:${idempotencyKey}`, JSON.stringify(payload), "EX", 300).catch(() => {});
      }
      await db.collection("clientRoomAttempts").doc(`${hostId}_${idempotencyKey}`).set({
        roomId: docRef.id,
        roomCode,
        hostId,
        createdAt: FieldValue.serverTimestamp(),
      }).catch(() => {});
    }

    return res.status(201).json({
      roomId: docRef.id,
      roomCode
    });
  } catch (error) {
    console.error("[POST /api/rooms/create] Error:", error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

/**
 * POST /api/rooms/join
 * Joins an existing waiting duel room using the 6-character roomCode.
 * Requires Authentication.
 */
router.post("/join", authenticateToken, async (req, res) => {
  const { roomCode } = req.body;
  const guestId = req.user.uid;

  if (!roomCode) {
    return res.status(400).json({ error: "Room code is required" });
  }

  const cleanCode = String(roomCode).trim().toUpperCase();

  try {
    let roomDoc = null;

    // Fast path: O(1) Redis lookup
    if (redisClient) {
      const cachedRoomId = await redisClient.get(`room_code:${cleanCode}`).catch(() => null);
      if (cachedRoomId) {
        const snap = await db.collection("rooms").doc(cachedRoomId).get();
        if (snap.exists) {
          roomDoc = snap;
        }
      }
    }

    // Fallback: Query Firestore if not found in Redis
    if (!roomDoc) {
      const querySnap = await db.collection("rooms")
        .where("roomCode", "==", cleanCode)
        .where("status", "==", "waiting")
        .limit(1)
        .get();

      if (!querySnap.empty) {
        roomDoc = querySnap.docs[0];
      }
    }

    if (!roomDoc) {
      // Check if room exists but status is already active/completed
      const codeOnlySnap = await db.collection("rooms")
        .where("roomCode", "==", cleanCode)
        .limit(1)
        .get();

      if (codeOnlySnap.empty) {
        return res.status(404).json({ error: "Room not found" });
      } else {
        const existingRoom = codeOnlySnap.docs[0].data();
        if (existingRoom.creatorId === guestId) {
          return res.status(200).json({
            roomId: codeOnlySnap.docs[0].id,
            roomCode: cleanCode
          });
        }
        return res.status(400).json({ error: `Room is already ${existingRoom.status}` });
      }
    }

    const roomData = roomDoc.data();

    // 2. Check if already in participants list
    if (roomData.participants && roomData.participants[guestId]) {
      return res.status(200).json({
        roomId: roomDoc.id,
        roomCode: cleanCode
      });
    }

    if (roomData.status !== "waiting") {
      return res.status(400).json({ error: `Room is already ${roomData.status}` });
    }

    // 3. Update room document in Firestore
    await roomDoc.ref.update({
      [`participants.${guestId}`]: {
        userId: guestId,
        ready: false,
        score: 0,
        testCasesPassed: 0,
        progress: 0,
        solved: false,
        bestCode: ""
      }
    });

    console.log(`[POST /api/rooms/join] Guest ${guestId} joined room ${roomDoc.id} (code ${cleanCode})`);

    return res.status(200).json({
      roomId: roomDoc.id,
      roomCode: cleanCode
    });
  } catch (error) {
    console.error("[POST /api/rooms/join] Error:", error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

/**
 * POST /api/rooms/:roomId/start
 *
 * Lazily selects the problemId and transitions a waiting room to "active".
 * Only the room creator can start, and all participants (min 2) must be ready.
 */
router.post("/:roomId/start", authenticateToken, async (req, res) => {
  const { roomId } = req.params;
  const uid = req.user.uid;

  try {
    const problemId = await getRandomProblemId();
    const roomRef = db.collection("rooms").doc(roomId);

    const txResult = await db.runTransaction(async (transaction) => {
      const snap = await transaction.get(roomRef);
      if (!snap.exists) {
        return { status: 404, error: "Room not found" };
      }

      const data = snap.data() || {};
      if (data.creatorId !== uid) {
        return { status: 403, error: "Only the room creator can start the match" };
      }

      // Idempotent if already active with a problemId
      if (data.status === "active" && data.problemId) {
        return { status: 200, problemId: data.problemId, alreadyActive: true };
      }

      if (data.status !== "waiting") {
        return { status: 400, error: `Cannot start room in status '${data.status}'` };
      }

      const participantsList = Object.values(data.participants || {});
      if (participantsList.length < 2) {
        return { status: 400, error: "At least 2 players are required to start" };
      }
      if (!participantsList.every((p) => p.ready)) {
        return { status: 400, error: "All players must be ready before starting" };
      }

      const finalProblemId = data.problemId || problemId;
      transaction.update(roomRef, {
        status: "active",
        problemId: finalProblemId,
        startedAt: FieldValue.serverTimestamp(),
      });

      return { status: 200, problemId: finalProblemId };
    });

    if (txResult.status !== 200) {
      return res.status(txResult.status).json({ error: txResult.error });
    }

    console.log(`[POST /api/rooms/${roomId}/start] Started match with problem ${txResult.problemId}`);
    return res.status(200).json({
      success: true,
      roomId,
      problemId: txResult.problemId,
    });
  } catch (error) {
    console.error(`[POST /api/rooms/${roomId}/start] Error:`, error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

const { internalAuth } = require("../middlewares/internalAuth");

/**
 * POST /api/rooms/create-internal
 *
 * Internal-only endpoint called by the Realtime Server when a matchmaker
 * pair is found (defaults to status="active" with problemId) or when a
 * friend challenge is accepted (status="waiting", lazyProblem=true).
 *
 * Protected by x-internal-secret header (no Firebase Auth).
 */
router.post("/create-internal", internalAuth, async (req, res) => {
  const {
    player1Id,
    player2Id,
    matchAttemptId,
    status = "active",
    lazyProblem = false,
  } = req.body;

  if (!player1Id || !player2Id) {
    return res.status(400).json({ error: "player1Id and player2Id are required" });
  }

  const roomStatus = status === "waiting" ? "waiting" : "active";

  try {
    // Idempotency check: return existing room if this matchAttemptId was already processed
    if (matchAttemptId) {
      const redisKey = `match_attempt:${matchAttemptId}`;
      if (redisClient) {
        const cachedRoomId = await redisClient.get(redisKey).catch(() => null);
        if (cachedRoomId) {
          console.log(`[POST /api/rooms/create-internal] Idempotent hit (Redis): matchAttemptId=${matchAttemptId} -> roomId=${cachedRoomId}`);
          return res.status(200).json({ roomId: cachedRoomId });
        }
      }

      const attemptSnap = await db.collection("matchAttempts").doc(matchAttemptId).get().catch(() => null);
      if (attemptSnap && attemptSnap.exists) {
        const existingRoomId = attemptSnap.data().roomId;
        if (redisClient) {
          await redisClient.set(redisKey, existingRoomId, "EX", 300).catch(() => {});
        }
        console.log(`[POST /api/rooms/create-internal] Idempotent hit (Firestore): matchAttemptId=${matchAttemptId} -> roomId=${existingRoomId}`);
        return res.status(200).json({ roomId: existingRoomId });
      }
    }

    // 1. Pick problem immediately unless lazyProblem is requested (friend challenges)
    const problemId = lazyProblem ? null : await getRandomProblemId();

    // 2. Generate a unique roomCode
    const roomCode = await generateUniqueRoomCode();
    if (!roomCode) {
      return res.status(500).json({ error: "Failed to generate a unique room code" });
    }

    // 3. Build participant stubs for both players
    const isActive = roomStatus === "active";
    const participantStub = (uid) => ({
      userId: uid,
      ready: isActive,      // matched players are implicitly ready; waiting challenges toggle ready in RoomPage
      score: 0,
      testCasesPassed: 0,
      progress: 0,
      solved: false,
      bestCode: "",
    });

    const roomDoc = {
      roomCode,
      creatorId: player1Id,
      problemId,
      status: roomStatus,
      matchId: null,
      startedAt: isActive ? FieldValue.serverTimestamp() : null,
      completedAt: null,
      createdAt: FieldValue.serverTimestamp(),
      participants: {
        [player1Id]: participantStub(player1Id),
        [player2Id]: participantStub(player2Id),
      },
    };

    const docRef = await db.collection("rooms").add(roomDoc);

    // Cache roomCode -> roomId mapping in Redis with 5-minute TTL
    if (redisClient) {
      await redisClient.set(`room_code:${roomCode}`, docRef.id, "EX", 300).catch(() => {});
    }

    console.log(
      `[POST /api/rooms/create-internal] Created ${roomStatus} room ${docRef.id} ` +
      `(${roomCode}) for ${player1Id} vs ${player2Id} — problem: ${problemId || 'lazy'}`
    );

    // Save idempotency record before returning response
    if (matchAttemptId) {
      const redisKey = `match_attempt:${matchAttemptId}`;
      if (redisClient) {
        await redisClient.set(redisKey, docRef.id, "EX", 300).catch(() => {});
      }
      await db.collection("matchAttempts").doc(matchAttemptId).set({
        roomId: docRef.id,
        player1Id,
        player2Id,
        createdAt: FieldValue.serverTimestamp(),
      }).catch(() => {});
    }

    return res.status(201).json({ roomId: docRef.id });
  } catch (error) {
    console.error("[POST /api/rooms/create-internal] Error:", error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

module.exports = router;

