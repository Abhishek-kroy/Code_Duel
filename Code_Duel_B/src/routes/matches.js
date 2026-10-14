const express = require("express");
const router  = express.Router();
const { db }  = require("../config/firebase");
const { authenticateToken } = require("../middlewares/auth");
const { generateInternalAuthHeaders } = require("../middlewares/internalAuth");

const REALTIME_URL = process.env.REALTIME_SERVER_URL || "http://localhost:3001";

/**
 * Push a match-result job to the BullMQ queue via the Realtime Server's
 * internal HTTP endpoint. Authenticated via HMAC-SHA256 signature headers.
 */
async function enqueueMatchResult(payload) {
  const authHeaders = generateInternalAuthHeaders(payload);
  const res = await fetch(`${REALTIME_URL}/internal/match-result`, {
    method:  "POST",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Realtime server rejected match-result: ${res.status} ${text}`);
  }
  return res.json();
}

/**
 * POST /api/matches/complete
 *
 * Called by the frontend at the end of every match (public or private).
 * Verifies the claimed outcome against authoritative room state, fetches
 * current ELO ratings, and enqueues the ELO update job.
 *
 * Requires Bearer ID token in Authorization header.
 *
 * Body: {
 *   matchId:   string,
 *   roomId:    string,
 *   winnerId:  string | null,   // null → isDraw = true
 *   loserId:   string | null,   // null → isDraw = true
 *   player1Id: string,          // always required
 *   player2Id: string,          // always required
 *   isDraw:    boolean,
 *   matchType: 'public' | 'private',
 * }
 *
 * Returns { success: true }
 */
router.post("/complete", authenticateToken, async (req, res) => {
  const {
    matchId,
    roomId,
    player1Id,
    player2Id,
    winnerId,
    loserId,
    isDraw    = false,
    matchType = "public",
  } = req.body;

  if (!matchId || !roomId || !player1Id || !player2Id) {
    return res.status(400).json({
      error: "matchId, roomId, player1Id, player2Id are required",
    });
  }
  if (!isDraw && (!winnerId || !loserId)) {
    return res.status(400).json({
      error: "winnerId and loserId are required unless isDraw is true",
    });
  }
  if (!["public", "private"].includes(matchType)) {
    return res.status(400).json({ error: "matchType must be 'public' or 'private'" });
  }

  try {
    // 1. Authoritative Room Outcome Verification
    const roomSnap = await db.collection("rooms").doc(roomId).get();
    if (!roomSnap.exists) {
      console.warn(`[POST /api/matches/complete] Room not found: roomId=${roomId}`);
      return res.status(404).json({ error: "Room not found" });
    }

    const roomData = roomSnap.data() || {};
    const participants = roomData.participants || {};

    if (!participants[player1Id] || !participants[player2Id]) {
      console.warn(`[POST /api/matches/complete] Missing participants in room doc: roomId=${roomId}`);
      return res.status(400).json({
        error: "One or both players are not registered participants of this room",
      });
    }

    // PRODUCTION TODO: Durable fix for match-result integrity:
    // Stop letting clients write their own score/testCasesPassed/solved/progress into Firestore directly.
    // Authoritative scores and solved status should only ever be written by a trusted backend process
    // derived from Compiler_Server's judged result (e.g. via BullMQ results queue).
    // Firestore security rules for rooms/{roomId} must restrict client writes so participant score fields
    // are immutable to clients (enforced via request.resource.data.diff(resource.data).affectedKeys()).

    if (!isDraw) {
      if (winnerId !== player1Id && winnerId !== player2Id) {
        return res.status(400).json({ error: "winnerId must be one of the match participants" });
      }
      if (loserId !== player1Id && loserId !== player2Id) {
        return res.status(400).json({ error: "loserId must be one of the match participants" });
      }
      if (winnerId === loserId) {
        return res.status(400).json({ error: "winnerId and loserId cannot be identical" });
      }

      const winnerP = participants[winnerId] || {};
      const loserP  = participants[loserId]  || {};

      const winnerSolved      = Boolean(winnerP.solved);
      const loserSolved       = Boolean(loserP.solved);
      const winnerScore       = Number(winnerP.score ?? winnerP.testCasesPassed ?? 0);
      const loserScore        = Number(loserP.score ?? loserP.testCasesPassed ?? 0);
      const loserSurrendered  = Boolean(loserP.surrendered);

      let isOutcomeConsistent = false;
      if (loserSurrendered) {
        isOutcomeConsistent = true;
      } else if (winnerSolved && !loserSolved) {
        isOutcomeConsistent = true;
      } else if (winnerSolved && loserSolved) {
        // Both solved, winner can win on time or order
        isOutcomeConsistent = true;
      } else if (!winnerSolved && !loserSolved) {
        // Neither solved; win requires higher score
        isOutcomeConsistent = winnerScore > loserScore;
      }

      if (!isOutcomeConsistent) {
        console.warn(
          `[POST /api/matches/complete] 409 Conflict: claimed winner=${winnerId} ` +
          `(solved=${winnerSolved}, score=${winnerScore}) vs loser=${loserId} ` +
          `(solved=${loserSolved}, score=${loserScore}, surrendered=${loserSurrendered}) in room=${roomId}`
        );
        return res.status(409).json({
          error: "Conflict: Claimed match outcome is inconsistent with room results",
        });
      }
    } else {
      // For draw: verify neither participant solved alone and scores match
      const p1 = participants[player1Id] || {};
      const p2 = participants[player2Id] || {};
      const p1Solved = Boolean(p1.solved);
      const p2Solved = Boolean(p2.solved);
      const p1Score  = Number(p1.score ?? p1.testCasesPassed ?? 0);
      const p2Score  = Number(p2.score ?? p2.testCasesPassed ?? 0);
      const p1Surrendered = Boolean(p1.surrendered);
      const p2Surrendered = Boolean(p2.surrendered);

      const isDrawConsistent =
        p1Solved === p2Solved &&
        p1Score === p2Score &&
        !p1Surrendered &&
        !p2Surrendered;

      if (!isDrawConsistent) {
        console.warn(
          `[POST /api/matches/complete] 409 Conflict: claimed draw but room state is unequal in room=${roomId}`
        );
        return res.status(409).json({
          error: "Conflict: Claimed draw is inconsistent with room results",
        });
      }
    }

    // 2. Fetch both players' current ratings in parallel
    const [snap1, snap2] = await Promise.all([
      db.collection("users").doc(player1Id).get(),
      db.collection("users").doc(player2Id).get(),
    ]);

    if (!snap1.exists || !snap2.exists) {
      return res.status(404).json({ error: "One or both player profiles not found" });
    }

    const rating1 = snap1.data().rating ?? 1000;
    const rating2 = snap2.data().rating ?? 1000;

    let jobPayload;

    if (isDraw) {
      jobPayload = {
        roomId,
        matchId,
        isDraw:    true,
        matchType,
        winnerId:  player1Id,
        loserId:   player2Id,
        winnerRating: rating1,
        loserRating:  rating2,
      };
    } else {
      const winnerRating = winnerId === player1Id ? rating1 : rating2;
      const loserRating  = loserId  === player1Id ? rating1 : rating2;

      jobPayload = {
        roomId,
        matchId,
        isDraw:    false,
        matchType,
        winnerId,
        loserId,
        winnerRating,
        loserRating,
      };
    }

    // Fire-and-forget — if realtime server is unreachable, log it but still return 200
    // (the match document in Firestore is already written by DuelPage)
    enqueueMatchResult(jobPayload)
      .then(() => {
        console.log(
          `[POST /api/matches/complete] Enqueued ELO job — ` +
          `matchId=${matchId} isDraw=${isDraw} matchType=${matchType}`
        );
      })
      .catch((err) => {
        console.error("[POST /api/matches/complete] ELO enqueue failed (non-fatal):", err.message);
      });

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("[POST /api/matches/complete] Error:", err.message);
    return res.status(500).json({ error: "Internal server error", message: err.message });
  }
});

/**
 * GET /api/matches?matchType=public|private&limit=<n>
 *
 * Returns the authenticated user's past matches (newest first).
 * Reads from the Firestore "matches" collection filtered by participantIds.
 */
router.get("/", authenticateToken, async (req, res) => {
  const uid = req.user.uid;
  const { matchType, limit: limitParam } = req.query;
  const limit = Math.min(parseInt(limitParam) || 20, 50);

  try {
    // Only filter by participantIds — avoids needing a composite Firestore index.
    // matchType filtering is done in-memory below.
    const snap = await db.collection("matches")
      .where("participantIds", "array-contains", uid)
      .get();

    let docs = snap.docs.map((d) => {
      const data = d.data();
      return {
        id:               d.id,
        matchType:        data.matchType || "private",
        problemId:        data.problemId,
        winnerId:         data.winnerId,
        participantIds:   data.participantIds,
        completionReason: data.completionReason,
        durationSeconds:  data.durationSeconds,
        ratingDelta:      data.ratingDelta || {},
        participants:     data.participants || [],
        startedAt:        data.startedAt?.toDate?.()?.toISOString()   ?? null,
        completedAt:      data.completedAt?.toDate?.()?.toISOString() ?? null,
      };
    });

    // In-memory matchType filter
    if (matchType && ["public", "private"].includes(matchType)) {
      docs = docs.filter((d) => d.matchType === matchType);
    }

    // Sort newest first
    docs.sort((a, b) => {
      if (!a.completedAt) return 1;
      if (!b.completedAt) return -1;
      return new Date(b.completedAt) - new Date(a.completedAt);
    });

    return res.status(200).json(docs.slice(0, limit));
  } catch (err) {
    console.error("[GET /api/matches] Error:", err.message);
    return res.status(500).json({ error: "Internal server error", message: err.message });
  }
});

module.exports = router;
