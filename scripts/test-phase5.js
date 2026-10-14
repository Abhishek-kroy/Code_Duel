const test = require('node:test');
const assert = require('node:assert/strict');
const { getAllowedDelta, MAX_MATCHES_PER_TICK } = require('../Realtime_Server/src/matchmaker/index');
const { getBucketForRating } = require('../Realtime_Server/src/matchmaker/queue');

// ── Test Phase 5: Matchmaker ELO Bucketing & Window Widening ──────────────────

test('5a. Bucket definitions and boundary detection', () => {
  assert.equal(getBucketForRating(1199).id, '0_1200');
  assert.equal(getBucketForRating(1200).id, '1200_1400');
  assert.equal(getBucketForRating(1399).id, '1200_1400');
  assert.equal(getBucketForRating(1400).id, '1400_1600');
  assert.equal(getBucketForRating(2050).id, '2000_plus');

  // Boundary players across bucket edge (e.g. 1195 and 1205) have delta = 10,
  // which is well within base rating window of 200
  const p1 = { rating: 1195, waitMs: 0 };
  const p2 = { rating: 1205, waitMs: 0 };
  const delta = Math.abs(p2.rating - p1.rating);
  const allowed = Math.max(getAllowedDelta(p1.waitMs), getAllowedDelta(p2.waitMs));

  assert.ok(delta <= allowed, 'Boundary players within delta must be matched!');
});

test('5b. Progressive window widening expands delta over wait time', () => {
  // 0-10s -> ±200
  assert.equal(getAllowedDelta(0), 200);
  assert.equal(getAllowedDelta(9999), 200);

  // 10-30s -> ±400
  assert.equal(getAllowedDelta(10001), 400);
  assert.equal(getAllowedDelta(29999), 400);

  // > 30s -> ±800
  assert.equal(getAllowedDelta(30001), 800);
  assert.equal(getAllowedDelta(60000), 800);

  // Two players with 350 ELO gap:
  // At 5s wait -> not eligible (350 > 200)
  // At 15s wait -> eligible (350 <= 400)
  const p1 = { rating: 1200, waitMs: 5000 };
  const p2 = { rating: 1550, waitMs: 5000 };
  const gap = Math.abs(p2.rating - p1.rating);

  assert.ok(gap > Math.max(getAllowedDelta(p1.waitMs), getAllowedDelta(p2.waitMs)));

  // After 15s wait:
  p1.waitMs = 15000;
  assert.ok(gap <= Math.max(getAllowedDelta(p1.waitMs), getAllowedDelta(p2.waitMs)));
});

test('5c. Concurrent dequeue race safety simulation (Lua atomic match)', () => {
  // Simulate Lua script logic in JS
  const queue = new Map([
    ['p1', '1400'],
    ['p2', '1410'],
  ]);

  function atomicMatch(p1Id, p1Score, p2Id, p2Score) {
    const s1 = queue.get(p1Id);
    const s2 = queue.get(p2Id);
    if (!s1 || !s2) return 0;
    if (s1 !== p1Score || s2 !== p2Score) return 0;
    queue.delete(p1Id);
    queue.delete(p2Id);
    return 1;
  }

  // Two concurrent ticks attempt to dequeue the same pair at the exact same moment
  const resTick1 = atomicMatch('p1', '1400', 'p2', '1410');
  const resTick2 = atomicMatch('p1', '1400', 'p2', '1410');

  // Exactly one must succeed (1), the second must fail (0)
  assert.equal(resTick1 + resTick2, 1, 'Only one tick can dequeue the pair!');
  assert.equal(queue.has('p1'), false);
  assert.equal(queue.has('p2'), false);
});

test('5d. Max matches per tick cap is respected under a large queue', () => {
  // Simulate 100 players in queue
  const largeQueue = [];
  for (let i = 0; i < 100; i++) {
    largeQueue.push({
      userId: `user-${i}`,
      rating: 1000 + i * 5, // all within 5 rating of neighbor
      waitMs: 1000,
    });
  }

  let matchesCount = 0;
  const matchedSet = new Set();

  for (let i = 0; i < largeQueue.length - 1; i++) {
    if (matchesCount >= MAX_MATCHES_PER_TICK) break;
    const p1 = largeQueue[i];
    if (matchedSet.has(p1.userId)) continue;

    for (let j = i + 1; j < largeQueue.length; j++) {
      const p2 = largeQueue[j];
      if (matchedSet.has(p2.userId)) continue;

      const gap = Math.abs(p2.rating - p1.rating);
      if (gap <= getAllowedDelta(p1.waitMs)) {
        matchedSet.add(p1.userId);
        matchedSet.add(p2.userId);
        matchesCount++;
        break;
      }
    }
  }

  assert.equal(matchesCount, MAX_MATCHES_PER_TICK);
  assert.equal(matchedSet.size, MAX_MATCHES_PER_TICK * 2);
  assert.equal(MAX_MATCHES_PER_TICK, 20);
});
