const test = require('node:test');
const assert = require('node:assert/strict');

// ── Test Phase 4: Disconnect / Reconnect Grace Period ─────────────────────────

// Simulate the Firestore transactional state machine for disconnect / reconnect / timeout
class MockRoomStore {
  constructor(initialRooms = {}) {
    this.rooms = new Map(Object.entries(initialRooms));
    this.matches = new Map();
  }

  async runTransaction(updateFn) {
    const transaction = {
      get: async (ref) => {
        const data = this.rooms.get(ref.id);
        return {
          exists: !!data,
          data: () => (data ? JSON.parse(JSON.stringify(data)) : null),
        };
      },
      update: (ref, updates) => {
        const current = this.rooms.get(ref.id);
        if (!current) throw new Error('Document does not exist');
        // Handle nested dot notation like participants.uid.connectionState
        const updated = JSON.parse(JSON.stringify(current));
        for (const [key, val] of Object.entries(updates)) {
          if (key.includes('.')) {
            const parts = key.split('.');
            let target = updated;
            for (let i = 0; i < parts.length - 1; i++) {
              if (!target[parts[i]]) target[parts[i]] = {};
              target = target[parts[i]];
            }
            target[parts[parts.length - 1]] = val;
          } else {
            updated[key] = val;
          }
        }
        this.rooms.set(ref.id, updated);
      },
      set: (ref, doc) => {
        this.matches.set(ref.id, JSON.parse(JSON.stringify(doc)));
      },
    };
    return updateFn(transaction);
  }

  async handleDisconnect(roomId, userId) {
    return this.runTransaction(async (t) => {
      const snap = await t.get({ id: roomId });
      if (!snap.exists) return { noop: true, reason: 'Room not found' };
      const data = snap.data();
      if (data.status !== 'active' && data.status !== 'DISCONNECT_GRACE') {
        return { noop: true, reason: `Status is ${data.status}` };
      }
      if (!data.participants[userId]) {
        return { noop: true, reason: 'User not participant' };
      }

      const nowMs = Date.now();
      const deadlineMs = nowMs + 30000;

      if (data.status === 'DISCONNECT_GRACE') {
        t.update({ id: roomId }, {
          [`participants.${userId}.connectionState`]: 'disconnected',
        });
        return {
          status: 'DISCONNECT_GRACE',
          bothDisconnected: true,
          deadline: data.disconnect?.deadlineMs || deadlineMs,
        };
      }

      t.update({ id: roomId }, {
        status: 'DISCONNECT_GRACE',
        [`participants.${userId}.connectionState`]: 'disconnected',
        disconnect: { userId, deadlineMs },
      });

      return { status: 'DISCONNECT_GRACE', userId, deadline: deadlineMs };
    });
  }

  async handleReconnect(roomId, userId) {
    return this.runTransaction(async (t) => {
      const snap = await t.get({ id: roomId });
      if (!snap.exists) return { error: 'Room not found' };
      const data = snap.data();
      if (data.status === 'completed' || data.status === 'abandoned') {
        return { status: data.status, completed: true };
      }
      if (data.status === 'DISCONNECT_GRACE') {
        if (data.disconnect?.userId === userId) {
          t.update({ id: roomId }, {
            status: 'active',
            disconnect: null,
            [`participants.${userId}.connectionState`]: 'connected',
          });
          return { status: 'active', reconnected: true };
        }
      }
      return { status: data.status, reconnected: false };
    });
  }

  async handleTimeout(roomId, userId, simulatedNowMs = Date.now()) {
    return this.runTransaction(async (t) => {
      const snap = await t.get({ id: roomId });
      if (!snap.exists) return { noop: true, reason: 'Room not found' };
      const data = snap.data();
      if (data.status !== 'DISCONNECT_GRACE') {
        return { noop: true, reason: `Status is ${data.status}` };
      }
      if (data.disconnect?.userId !== userId) {
        return { noop: true, reason: 'userId mismatch' };
      }
      if (data.disconnect.deadlineMs > simulatedNowMs) {
        return { noop: true, reason: 'Deadline has not passed' };
      }

      const participants = data.participants || {};
      const participantIds = Object.keys(participants);
      const otherParticipantId = participantIds.find((id) => id !== userId);

      const userState = participants[userId]?.connectionState;
      const otherState = otherParticipantId ? participants[otherParticipantId]?.connectionState : null;
      const bothDisconnected = userState === 'disconnected' && otherState === 'disconnected';

      const matchId = `match_${roomId}`;

      if (bothDisconnected || !otherParticipantId) {
        t.set({ id: matchId }, {
          winnerId: null,
          completionReason: 'both_disconnected',
        });
        t.update({ id: roomId }, {
          status: 'completed',
          winnerId: null,
          matchId,
          completionReason: 'both_disconnected',
        });
        return { completed: true, bothDisconnected: true };
      } else {
        t.set({ id: matchId }, {
          winnerId: otherParticipantId,
          completionReason: 'disconnect',
        });
        t.update({ id: roomId }, {
          status: 'completed',
          winnerId: otherParticipantId,
          matchId,
          completionReason: 'disconnect',
        });
        return { completed: true, winnerId: otherParticipantId };
      }
    });
  }
}

test('4a. Reconnect before deadline resumes the match correctly', async () => {
  const store = new MockRoomStore({
    'room-1': {
      status: 'active',
      participants: {
        'p1': { userId: 'p1', connectionState: 'connected' },
        'p2': { userId: 'p2', connectionState: 'connected' },
      },
    },
  });

  // p1 disconnects
  const discResult = await store.handleDisconnect('room-1', 'p1');
  assert.equal(discResult.status, 'DISCONNECT_GRACE');
  assert.equal(store.rooms.get('room-1').status, 'DISCONNECT_GRACE');
  assert.equal(store.rooms.get('room-1').participants.p1.connectionState, 'disconnected');

  // p1 reconnects before deadline
  const reconResult = await store.handleReconnect('room-1', 'p1');
  assert.equal(reconResult.status, 'active');
  assert.equal(reconResult.reconnected, true);
  assert.equal(store.rooms.get('room-1').status, 'active');
  assert.equal(store.rooms.get('room-1').disconnect, null);
  assert.equal(store.rooms.get('room-1').participants.p1.connectionState, 'connected');
});

test('4b. Timeout fires after grace period expires forfeits correctly to opponent', async () => {
  const store = new MockRoomStore({
    'room-1': {
      status: 'active',
      participants: {
        'p1': { userId: 'p1', connectionState: 'connected' },
        'p2': { userId: 'p2', connectionState: 'connected' },
      },
    },
  });

  const discResult = await store.handleDisconnect('room-1', 'p1');
  const deadline = discResult.deadline;

  // Timeout fires after deadline
  const timeoutResult = await store.handleTimeout('room-1', 'p1', deadline + 100);
  assert.equal(timeoutResult.completed, true);
  assert.equal(timeoutResult.winnerId, 'p2');
  assert.equal(store.rooms.get('room-1').status, 'completed');
  assert.equal(store.rooms.get('room-1').winnerId, 'p2');
});

test('4c. Reconnect and timeout racing each other resolve to exactly one consistent outcome', async () => {
  const store = new MockRoomStore({
    'room-1': {
      status: 'active',
      participants: {
        'p1': { userId: 'p1', connectionState: 'connected' },
        'p2': { userId: 'p2', connectionState: 'connected' },
      },
    },
  });

  const discResult = await store.handleDisconnect('room-1', 'p1');
  const deadline = discResult.deadline;

  // Simulate concurrent race between reconnect and timeout
  const [resReconnect, resTimeout] = await Promise.all([
    store.handleReconnect('room-1', 'p1'),
    store.handleTimeout('room-1', 'p1', deadline + 100),
  ]);

  // Exactly one of the two must succeed; the other must yield to the transactional transition
  const reconnectWon = resReconnect.reconnected && resTimeout.noop;
  const timeoutWon = resTimeout.completed && resReconnect.completed;

  assert.ok(
    reconnectWon || timeoutWon,
    'Transactional guard must ensure atomic resolution without inconsistent state!'
  );
});

test('4d. Timeout job firing twice is a safe no-op the second time', async () => {
  const store = new MockRoomStore({
    'room-1': {
      status: 'active',
      participants: {
        'p1': { userId: 'p1', connectionState: 'connected' },
        'p2': { userId: 'p2', connectionState: 'connected' },
      },
    },
  });

  const discResult = await store.handleDisconnect('room-1', 'p1');
  const deadline = discResult.deadline;

  // First timeout run
  const res1 = await store.handleTimeout('room-1', 'p1', deadline + 100);
  assert.equal(res1.completed, true);

  // Second duplicate timeout run
  const res2 = await store.handleTimeout('room-1', 'p1', deadline + 100);
  assert.equal(res2.noop, true);
  assert.equal(res2.reason, 'Status is completed');
});

test('4e. Both players disconnected resolves to both_disconnected with no winner', async () => {
  const store = new MockRoomStore({
    'room-1': {
      status: 'active',
      participants: {
        'p1': { userId: 'p1', connectionState: 'connected' },
        'p2': { userId: 'p2', connectionState: 'connected' },
      },
    },
  });

  // Both players disconnect
  await store.handleDisconnect('room-1', 'p1');
  const disc2 = await store.handleDisconnect('room-1', 'p2');
  assert.equal(disc2.bothDisconnected, true);

  // Timeout fires
  const timeoutResult = await store.handleTimeout('room-1', 'p1', disc2.deadline + 100);
  assert.equal(timeoutResult.completed, true);
  assert.equal(timeoutResult.bothDisconnected, true);
  assert.equal(store.rooms.get('room-1').status, 'completed');
  assert.equal(store.rooms.get('room-1').winnerId, null);
  assert.equal(store.rooms.get('room-1').completionReason, 'both_disconnected');
});
