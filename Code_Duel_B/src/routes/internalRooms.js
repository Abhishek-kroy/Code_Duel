const express = require('express');
const router = express.Router();
const { db } = require('../config/firebase');
const { FieldValue, Timestamp } = require('firebase-admin/firestore');
const { internalAuth, generateInternalAuthHeaders } = require('../middlewares/internalAuth');

const REALTIME_URL = process.env.REALTIME_SERVER_URL || 'http://localhost:3001';

/**
 * Enqueue match result to Realtime Server for ELO worker processing.
 */
async function enqueueMatchResult(payload) {
  const authHeaders = generateInternalAuthHeaders(payload);
  const res = await fetch(`${REALTIME_URL}/internal/match-result`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Realtime server rejected match-result: ${res.status} ${text}`);
  }
  return res.json();
}

/**
 * POST /internal/rooms/:roomId/disconnect
 *
 * Called directly and synchronously by Realtime Server on socket disconnect.
 * Body: { userId }
 */
router.post('/:roomId/disconnect', internalAuth, async (req, res) => {
  const { roomId } = req.params;
  const { userId } = req.body;

  if (!roomId || !userId) {
    return res.status(400).json({ error: 'roomId and userId are required' });
  }

  const roomRef = db.collection('rooms').doc(roomId);

  try {
    const result = await db.runTransaction(async (transaction) => {
      const snap = await transaction.get(roomRef);
      if (!snap.exists) {
        return { noop: true, reason: 'Room not found' };
      }

      const data = snap.data();
      const participants = data.participants || {};

      // Idempotent guard: only act on active or DISCONNECT_GRACE rooms
      if (data.status !== 'active' && data.status !== 'DISCONNECT_GRACE') {
        return { noop: true, reason: `Room status is ${data.status}` };
      }

      if (!participants[userId]) {
        return { noop: true, reason: 'User is not a participant' };
      }

      const nowMs = Date.now();
      const deadlineMs = nowMs + 30000;
      const deadlineTimestamp = Timestamp.fromMillis(deadlineMs);

      // If already in DISCONNECT_GRACE and the second user also disconnects
      if (data.status === 'DISCONNECT_GRACE') {
        transaction.update(roomRef, {
          [`participants.${userId}.connectionState`]: 'disconnected',
        });
        return {
          status: 'DISCONNECT_GRACE',
          bothDisconnected: true,
          deadline: data.disconnect?.deadlineMs || deadlineMs,
        };
      }

      // Transition active -> DISCONNECT_GRACE
      transaction.update(roomRef, {
        status: 'DISCONNECT_GRACE',
        [`participants.${userId}.connectionState`]: 'disconnected',
        disconnect: {
          userId,
          deadline: deadlineTimestamp,
          deadlineMs,
        },
      });

      return {
        status: 'DISCONNECT_GRACE',
        userId,
        deadline: deadlineMs,
      };
    });

    console.log(`[disconnect] roomId=${roomId} userId=${userId}:`, result);
    return res.status(200).json(result);
  } catch (err) {
    console.error(`[disconnect] Error for roomId=${roomId}:`, err.message);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /internal/rooms/:roomId/reconnect
 *
 * Called on socket connection if user had an active_room in Redis.
 * Body: { userId }
 */
router.post('/:roomId/reconnect', internalAuth, async (req, res) => {
  const { roomId } = req.params;
  const { userId } = req.body;

  if (!roomId || !userId) {
    return res.status(400).json({ error: 'roomId and userId are required' });
  }

  const roomRef = db.collection('rooms').doc(roomId);

  try {
    const result = await db.runTransaction(async (transaction) => {
      const snap = await transaction.get(roomRef);
      if (!snap.exists) {
        return { error: 'Room not found' };
      }

      const data = snap.data();
      if (data.status === 'completed' || data.status === 'abandoned') {
        return { status: data.status, completed: true };
      }

      const participants = data.participants || {};
      if (!participants[userId]) {
        return { error: 'User is not a participant' };
      }

      if (data.status === 'DISCONNECT_GRACE') {
        // If this user was the disconnected user, resume the match
        if (data.disconnect?.userId === userId) {
          transaction.update(roomRef, {
            status: 'active',
            disconnect: null,
            [`participants.${userId}.connectionState`]: 'connected',
          });
          return { status: 'active', reconnected: true };
        } else {
          // Other user was the disconnected one; mark this one connected
          transaction.update(roomRef, {
            [`participants.${userId}.connectionState`]: 'connected',
          });
          return { status: 'DISCONNECT_GRACE', reconnected: true };
        }
      }

      if (data.status === 'active') {
        transaction.update(roomRef, {
          [`participants.${userId}.connectionState`]: 'connected',
        });
        return { status: 'active', reconnected: true };
      }

      return { status: data.status };
    });

    console.log(`[reconnect] roomId=${roomId} userId=${userId}:`, result);
    return res.status(200).json(result);
  } catch (err) {
    console.error(`[reconnect] Error for roomId=${roomId}:`, err.message);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /internal/rooms/:roomId/disconnect-timeout
 *
 * Called by BullMQ disconnect worker after grace period expires.
 * Idempotently evaluates room state:
 * - If status !== 'DISCONNECT_GRACE' or disconnect.userId !== userId or deadline > now -> no-op.
 * - Otherwise transitions DISCONNECT_GRACE -> COMPLETED, writes match doc, enqueues ELO.
 * Body: { userId }
 */
router.post('/:roomId/disconnect-timeout', internalAuth, async (req, res) => {
  const { roomId } = req.params;
  const { userId } = req.body;

  if (!roomId || !userId) {
    return res.status(400).json({ error: 'roomId and userId are required' });
  }

  const roomRef = db.collection('rooms').doc(roomId);

  try {
    let outcome = null;

    await db.runTransaction(async (transaction) => {
      const snap = await transaction.get(roomRef);
      if (!snap.exists) {
        outcome = { noop: true, reason: 'Room not found' };
        return;
      }

      const data = snap.data();
      if (data.status !== 'DISCONNECT_GRACE') {
        outcome = { noop: true, reason: `Status is ${data.status}` };
        return;
      }

      if (data.disconnect?.userId !== userId) {
        outcome = { noop: true, reason: 'Disconnect userId mismatch' };
        return;
      }

      const deadlineMs =
        data.disconnect.deadlineMs ||
        (data.disconnect.deadline?.toMillis ? data.disconnect.deadline.toMillis() : 0);

      // Grace period deadline check
      if (deadlineMs > Date.now()) {
        outcome = { noop: true, reason: 'Deadline has not passed yet' };
        return;
      }

      const participants = data.participants || {};
      const participantIds = Object.keys(participants);
      const otherParticipantId = participantIds.find((id) => id !== userId);

      // Check if both are disconnected
      const userState = participants[userId]?.connectionState;
      const otherState = otherParticipantId ? participants[otherParticipantId]?.connectionState : null;
      const bothDisconnected = userState === 'disconnected' && otherState === 'disconnected';

      const matchId = `match_${roomId}_${Date.now()}`;
      const completedAt = FieldValue.serverTimestamp();

      if (bothDisconnected || !otherParticipantId) {
        // Both disconnected: no winner
        const matchDoc = {
          roomCode: data.roomCode,
          problemId: data.problemId,
          matchType: data.creatorId === 'matchmaker' ? 'public' : 'private',
          winnerId: null,
          participantIds,
          completionReason: 'both_disconnected',
          startedAt: data.startedAt,
          completedAt,
          participants: Object.values(participants),
        };

        transaction.set(db.collection('matches').doc(matchId), matchDoc);
        transaction.update(roomRef, {
          status: 'completed',
          winnerId: null,
          matchId,
          completedAt,
          completionReason: 'both_disconnected',
        });

        outcome = { completed: true, bothDisconnected: true, matchId };
      } else {
        // Opponent wins by disconnect forfeiture
        const winnerId = otherParticipantId;
        const loserId = userId;

        const matchDoc = {
          roomCode: data.roomCode,
          problemId: data.problemId,
          matchType: data.creatorId === 'matchmaker' ? 'public' : 'private',
          winnerId,
          participantIds,
          completionReason: 'disconnect',
          startedAt: data.startedAt,
          completedAt,
          participants: Object.values(participants),
        };

        transaction.set(db.collection('matches').doc(matchId), matchDoc);
        transaction.update(roomRef, {
          status: 'completed',
          winnerId,
          matchId,
          completedAt,
          completionReason: 'disconnect',
        });

        outcome = {
          completed: true,
          winnerId,
          loserId,
          matchId,
          matchType: data.creatorId === 'matchmaker' ? 'public' : 'private',
        };
      }
    });

    if (outcome && outcome.completed && outcome.winnerId) {
      // Fetch ratings and trigger ELO worker asynchronously
      const [snap1, snap2] = await Promise.all([
        db.collection('users').doc(outcome.winnerId).get(),
        db.collection('users').doc(outcome.loserId).get(),
      ]);

      const winnerRating = snap1.exists ? snap1.data().rating ?? 1000 : 1000;
      const loserRating = snap2.exists ? snap2.data().rating ?? 1000 : 1000;

      enqueueMatchResult({
        roomId,
        matchId: outcome.matchId,
        isDraw: false,
        matchType: outcome.matchType,
        winnerId: outcome.winnerId,
        loserId: outcome.loserId,
        winnerRating,
        loserRating,
      }).catch((err) => {
        console.error('[disconnect-timeout] Failed to enqueue ELO result:', err.message);
      });
    }

    console.log(`[disconnect-timeout] roomId=${roomId} userId=${userId} outcome:`, outcome);
    return res.status(200).json(outcome);
  } catch (err) {
    console.error(`[disconnect-timeout] Error for roomId=${roomId}:`, err.message);
    return res.status(500).json({ error: err.message });
  }
});

module.exports = router;
