const { db } = require('../config/firebase');
const { FieldValue } = require('firebase-admin/firestore');

/**
 * Sweeps orphaned and abandoned rooms in Firestore.
 *
 * Rules:
 * 1. Never touch active rooms with connected participants or ongoing gameplay.
 * 2. status === 'waiting' older than waitingThreshold (default 24h) -> sweep to 'abandoned'.
 * 3. status === 'active' older than activeThreshold (default 2h) with NO matchId,
 *    NO connected participants, and NO gameplay activity (zero submitCount, score, progress, lastCode) -> sweep to 'abandoned'.
 * 4. Never touch 'completed' rooms.
 *
 * @param {object} [options]
 * @param {boolean} [options.dryRun]
 * @param {number} [options.waitingThresholdMs]
 * @param {number} [options.activeThresholdMs]
 * @param {number} [options.batchSize]
 * @param {object} [options.dbOverride]
 * @returns {Promise<{ scanned: number, swept: number, sweptIds: string[], dryRun: boolean }>}
 */
async function sweepAbandonedRooms(options = {}) {
  const database = options.dbOverride || db;
  const dryRun =
    options.dryRun !== undefined
      ? options.dryRun
      : process.env.ROOM_SWEEPER_DRY_RUN === 'true';

  const waitingThresholdMs =
    options.waitingThresholdMs ||
    Number(process.env.ROOM_SWEEP_WAITING_HOURS || 24) * 60 * 60 * 1000;
  const activeThresholdMs =
    options.activeThresholdMs ||
    Number(process.env.ROOM_SWEEP_ACTIVE_HOURS || 2) * 60 * 60 * 1000;
  const batchSize =
    options.batchSize || Number(process.env.ROOM_SWEEP_BATCH_SIZE || 100);

  const now = Date.now();
  const waitingCutoffDate = new Date(now - waitingThresholdMs);
  const activeCutoffDate = new Date(now - activeThresholdMs);

  let totalScanned = 0;
  const sweptIds = [];

  console.log(
    `[roomSweeper] Starting sweep (dryRun=${dryRun}, waitingCutoff=${waitingCutoffDate.toISOString()}, activeCutoff=${activeCutoffDate.toISOString()})`
  );

  // ── 1. Sweep 'waiting' rooms older than cutoff ──────────────────────────────
  let lastWaitingDoc = null;
  while (true) {
    let query = database
      .collection('rooms')
      .where('status', '==', 'waiting')
      .where('createdAt', '<', waitingCutoffDate)
      .limit(batchSize);

    if (lastWaitingDoc) {
      query = query.startAfter(lastWaitingDoc);
    }

    const snap = await query.get();
    if (snap.empty) break;

    totalScanned += snap.docs.length;

    for (const doc of snap.docs) {
      const roomId = doc.id;
      if (dryRun) {
        console.log(`[roomSweeper] [DRY RUN] Would sweep waiting room: ${roomId}`);
        sweptIds.push(roomId);
        continue;
      }

      try {
        await database.runTransaction(async (transaction) => {
          const freshSnap = await transaction.get(doc.ref);
          if (!freshSnap.exists) return;
          const freshData = freshSnap.data();

          // Concurrency safety check: confirm status is still 'waiting'
          if (freshData.status === 'waiting') {
            transaction.update(doc.ref, {
              status: 'abandoned',
              completedAt: FieldValue.serverTimestamp(),
              completionReason: 'abandoned_no_activity',
            });
            sweptIds.push(roomId);
          }
        });
      } catch (err) {
        console.error(`[roomSweeper] Failed to sweep waiting room ${roomId}:`, err.message);
      }
    }

    lastWaitingDoc = snap.docs[snap.docs.length - 1];
    if (snap.docs.length < batchSize) break;
  }

  // ── 2. Sweep 'active' rooms older than activeCutoff with zero activity ──────
  let lastActiveDoc = null;
  while (true) {
    let query = database
      .collection('rooms')
      .where('status', '==', 'active')
      .where('startedAt', '<', activeCutoffDate)
      .limit(batchSize);

    if (lastActiveDoc) {
      query = query.startAfter(lastActiveDoc);
    }

    const snap = await query.get();
    if (snap.empty) break;

    totalScanned += snap.docs.length;

    for (const doc of snap.docs) {
      const roomId = doc.id;
      const data = doc.data();

      // Skip rooms that were completed or assigned a matchId
      if (data.matchId) {
        continue;
      }

      // Participant checks: confirm NO connected participant and NO gameplay activity
      const participants = Object.values(data.participants || {});

      // If any participant is connected (from Phase 4 connectionState), NEVER sweep
      const hasConnectedParticipant = participants.some(
        (p) => p.connectionState === 'connected'
      );
      if (hasConnectedParticipant) {
        continue;
      }

      // Conservative gameplay check: check for any signs of actual duel play
      const hasActivity = participants.some(
        (p) =>
          (p.submitCount && p.submitCount > 0) ||
          (p.score && p.score > 0) ||
          (p.progress && p.progress > 0) ||
          (p.lastCode && p.lastCode.trim().length > 0) ||
          p.solved
      );

      if (hasActivity) {
        continue;
      }

      if (dryRun) {
        console.log(`[roomSweeper] [DRY RUN] Would sweep abandoned active room: ${roomId}`);
        sweptIds.push(roomId);
        continue;
      }

      try {
        await database.runTransaction(async (transaction) => {
          const freshSnap = await transaction.get(doc.ref);
          if (!freshSnap.exists) return;
          const freshData = freshSnap.data();

          if (freshData.status === 'active' && !freshData.matchId) {
            const freshParticipants = Object.values(freshData.participants || {});
            const freshConnected = freshParticipants.some(
              (p) => p.connectionState === 'connected'
            );
            if (freshConnected) return;

            transaction.update(doc.ref, {
              status: 'abandoned',
              completedAt: FieldValue.serverTimestamp(),
              completionReason: 'abandoned_no_activity',
            });
            sweptIds.push(roomId);
          }
        });
      } catch (err) {
        console.error(`[roomSweeper] Failed to sweep active room ${roomId}:`, err.message);
      }
    }

    lastActiveDoc = snap.docs[snap.docs.length - 1];
    if (snap.docs.length < batchSize) break;
  }

  console.log(
    `[roomSweeper] Sweep complete — scanned: ${totalScanned}, swept: ${sweptIds.length}, dryRun: ${dryRun}, sweptIds: [${sweptIds.join(', ')}]`
  );

  return {
    scanned: totalScanned,
    swept: sweptIds.length,
    sweptIds,
    dryRun,
  };
}

/**
 * Starts the room sweeper on a recurring interval.
 *
 * @param {object} [options]
 * @param {number} [options.intervalMs] - Sweep interval in ms (default: 24 hours)
 */
function startRoomSweeper(options = {}) {
  const intervalMs =
    options.intervalMs ||
    Number(process.env.ROOM_SWEEPER_INTERVAL_HOURS || 24) * 60 * 60 * 1000;

  console.log(`[roomSweeper] Room sweeper scheduled every ${intervalMs / (60 * 60 * 1000)} hours`);

  // Run on interval
  const timer = setInterval(() => {
    sweepAbandonedRooms().catch((err) => {
      console.error('[roomSweeper] Scheduled sweep failed:', err.message);
    });
  }, intervalMs);

  timer.unref(); // Don't block Node process exit
  return timer;
}

module.exports = {
  sweepAbandonedRooms,
  startRoomSweeper,
};
