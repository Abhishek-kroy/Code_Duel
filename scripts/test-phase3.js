const test = require('node:test');
const assert = require('node:assert/strict');
const { sweepAbandonedRooms } = require('../Code_Duel_B/src/jobs/roomSweeper');

// Mock Firestore database to test all sweeping scenarios
function createMockDb(rooms) {
  const store = new Map(Object.entries(rooms));

  return {
    _store: store,
    collection(colName) {
      assert.equal(colName, 'rooms');
      return {
        where(field, op, val) {
          const self = this;
          return {
            where(field2, op2, val2) {
              return {
                limit(n) {
                  return {
                    startAfter(lastDoc) {
                      return this._execute(lastDoc, n);
                    },
                    get() {
                      return this._execute(null, n);
                    },
                    _execute(lastDoc, limit) {
                      let docs = Array.from(store.entries()).map(([id, data]) => ({
                        id,
                        data: () => data,
                        ref: { id },
                      }));

                      // Filter by status
                      docs = docs.filter((d) => d.data()[field] === val);

                      // Filter by date
                      if (op2 === '<') {
                        docs = docs.filter((d) => {
                          const date = d.data()[field2];
                          return date && new Date(date).getTime() < new Date(val2).getTime();
                        });
                      }

                      // Handle startAfter
                      if (lastDoc) {
                        const idx = docs.findIndex((d) => d.id === lastDoc.id);
                        if (idx !== -1) {
                          docs = docs.slice(idx + 1);
                        }
                      }

                      docs = docs.slice(0, limit);

                      return Promise.resolve({
                        empty: docs.length === 0,
                        docs,
                      });
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
    runTransaction(fn) {
      const transaction = {
        get(ref) {
          const data = store.get(ref.id);
          return Promise.resolve({
            exists: !!data,
            data: () => data,
          });
        },
        update(ref, updates) {
          const current = store.get(ref.id);
          store.set(ref.id, { ...current, ...updates });
        },
      };
      return fn(transaction);
    },
  };
}

test('3a. A waiting room older than 24h threshold gets swept to abandoned', async () => {
  const mockRooms = {
    'room-old-waiting': {
      status: 'waiting',
      createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    },
    'room-fresh-waiting': {
      status: 'waiting',
      createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(), // 10 mins ago
    },
  };

  const db = createMockDb(mockRooms);
  const result = await sweepAbandonedRooms({
    dbOverride: db,
    waitingThresholdMs: 24 * 60 * 60 * 1000,
    dryRun: false,
  });

  assert.equal(result.swept, 1);
  assert.deepEqual(result.sweptIds, ['room-old-waiting']);
  assert.equal(db._store.get('room-old-waiting').status, 'abandoned');
  assert.equal(db._store.get('room-fresh-waiting').status, 'waiting');
});

test('3b. An active room with activity is NOT swept, even if startedAt is old', async () => {
  const mockRooms = {
    'room-active-with-progress': {
      status: 'active',
      startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(), // 3 hours ago
      participants: {
        'p1': { submitCount: 2, score: 2, progress: 40, lastCode: 'int main() {}' },
        'p2': { submitCount: 1, score: 1, progress: 20, lastCode: 'x = 1' },
      },
    },
    'room-active-abandoned': {
      status: 'active',
      startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
      participants: {
        'p1': { submitCount: 0, score: 0, progress: 0, lastCode: '' },
        'p2': { submitCount: 0, score: 0, progress: 0, lastCode: '' },
      },
    },
  };

  const db = createMockDb(mockRooms);
  const result = await sweepAbandonedRooms({
    dbOverride: db,
    activeThresholdMs: 2 * 60 * 60 * 1000,
    dryRun: false,
  });

  assert.equal(result.swept, 1);
  assert.deepEqual(result.sweptIds, ['room-active-abandoned']);
  assert.equal(db._store.get('room-active-with-progress').status, 'active');
  assert.equal(db._store.get('room-active-abandoned').status, 'abandoned');
});

test('3c. A completed room is never touched by the sweeper', async () => {
  const mockRooms = {
    'room-completed': {
      status: 'completed',
      createdAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
      matchId: 'match-123',
    },
  };

  const db = createMockDb(mockRooms);
  const result = await sweepAbandonedRooms({
    dbOverride: db,
    waitingThresholdMs: 24 * 60 * 60 * 1000,
    dryRun: false,
  });

  assert.equal(result.swept, 0);
  assert.equal(db._store.get('room-completed').status, 'completed');
});

test('3d. A currently-active 2-minute-old match is never touched', async () => {
  const mockRooms = {
    'room-live-match': {
      status: 'active',
      startedAt: new Date(Date.now() - 2 * 60 * 1000).toISOString(), // 2 minutes ago
      participants: {
        'p1': { connectionState: 'connected' },
        'p2': { connectionState: 'connected' },
      },
    },
  };

  const db = createMockDb(mockRooms);
  const result = await sweepAbandonedRooms({
    dbOverride: db,
    activeThresholdMs: 2 * 60 * 60 * 1000,
    dryRun: false,
  });

  assert.equal(result.swept, 0);
  assert.equal(db._store.get('room-live-match').status, 'active');
});

test('3e. Pagination correctly processes across multiple batches', async () => {
  const mockRooms = {};
  for (let i = 1; i <= 5; i++) {
    mockRooms[`room-batch-${i}`] = {
      status: 'waiting',
      createdAt: new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString(),
    };
  }

  const db = createMockDb(mockRooms);
  const result = await sweepAbandonedRooms({
    dbOverride: db,
    batchSize: 2, // Forces 3 batches: 2, 2, 1
    waitingThresholdMs: 24 * 60 * 60 * 1000,
    dryRun: false,
  });

  assert.equal(result.swept, 5);
  for (let i = 1; i <= 5; i++) {
    assert.equal(db._store.get(`room-batch-${i}`).status, 'abandoned');
  }
});
