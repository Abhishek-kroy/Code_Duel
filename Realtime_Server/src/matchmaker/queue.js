const redisClient = require('../../redis/client');

const QUEUE_KEY = 'matchmaking_queue';
const JOINED_AT_KEY = 'queue_joined_at';

// ELO rating bands for bucketing
const BUCKET_DEFINITIONS = [
  { id: '0_1200',    min: 0,    max: 1200 },
  { id: '1200_1400', min: 1200, max: 1400 },
  { id: '1400_1600', min: 1400, max: 1600 },
  { id: '1600_1800', min: 1600, max: 1800 },
  { id: '1800_2000', min: 1800, max: 2000 },
  { id: '2000_plus', min: 2000, max: Infinity },
];

function getBucketForRating(rating) {
  return (
    BUCKET_DEFINITIONS.find((b) => rating >= b.min && rating < b.max) ||
    BUCKET_DEFINITIONS[BUCKET_DEFINITIONS.length - 1]
  );
}

/**
 * Add a player to the matchmaking queue.
 *
 * @param {string} userId
 * @param {number} rating
 * @returns {Promise<number>}
 */
async function joinQueue(userId, rating) {
  if (!userId || typeof userId !== 'string') {
    throw new TypeError('joinQueue: userId must be a non-empty string');
  }
  const score = Number(rating);
  if (!Number.isFinite(score)) {
    throw new TypeError('joinQueue: rating must be a finite number');
  }

  const now = Date.now();
  const bucket = getBucketForRating(score);

  // Maintain main sorted set, bucket sorted set, and join timestamp
  const [result] = await Promise.all([
    redisClient.zadd(QUEUE_KEY, score, userId),
    redisClient.zadd(`matchmaking_queue:${bucket.id}`, score, userId).catch(() => {}),
    redisClient.hset(JOINED_AT_KEY, userId, String(now)).catch(() => {}),
  ]);

  console.log(`[queue] joined: userId=${userId} rating=${score} bucket=${bucket.id}`);
  return result;
}

/**
 * Remove a player from the matchmaking queue.
 *
 * @param {string} userId
 * @returns {Promise<number>}
 */
async function leaveQueue(userId) {
  if (!userId || typeof userId !== 'string') {
    throw new TypeError('leaveQueue: userId must be a non-empty string');
  }

  // Remove from main queue, join timestamp, and all bucket sets
  const [result] = await Promise.all([
    redisClient.zrem(QUEUE_KEY, userId),
    redisClient.hdel(JOINED_AT_KEY, userId).catch(() => {}),
    ...BUCKET_DEFINITIONS.map((b) =>
      redisClient.zrem(`matchmaking_queue:${b.id}`, userId).catch(() => {})
    ),
  ]);

  console.log(`[queue] left: userId=${userId}`);
  return result;
}

/**
 * Return every player currently in the queue with their rating and wait time.
 *
 * Scaling limit notice:
 * ZRANGE 0 -1 reads the entire sorted set. For large queues, bucketed sorted sets
 * (matchmaking_queue:1200_1400) allow partitioning checks with ZCARD pre-checks.
 *
 * @returns {Promise<Array<{ userId: string, rating: number, joinedAt: number, waitMs: number }>>}
 */
async function getQueueState() {
  const [raw, joinedAtMap] = await Promise.all([
    redisClient.zrange(QUEUE_KEY, 0, -1, 'WITHSCORES'),
    redisClient.hgetall(JOINED_AT_KEY).catch(() => ({})),
  ]);

  const now = Date.now();
  const players = [];

  for (let i = 0; i < raw.length; i += 2) {
    const uid = raw[i];
    const rating = Number(raw[i + 1]);
    const joinedAt = joinedAtMap[uid] ? Number(joinedAtMap[uid]) : now;
    players.push({
      userId: uid,
      rating,
      joinedAt,
      waitMs: Math.max(0, now - joinedAt),
    });
  }

  return players;
}

module.exports = {
  joinQueue,
  leaveQueue,
  getQueueState,
  getBucketForRating,
  BUCKET_DEFINITIONS,
};
