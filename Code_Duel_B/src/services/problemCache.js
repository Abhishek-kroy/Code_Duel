const { db } = require("../config/firebase");
const redisClient = require("../redis/client");

const PROBLEM_IDS_KEY = "problems:ids";
const PROBLEM_LIST_KEY = "problems:all";
const PROBLEM_TTL_SECONDS = Number(process.env.PROBLEM_CACHE_TTL_SEC) || 600;

let memProblemIds = null;
let memProblemIdsExpiresAt = 0;
let pendingIdsPromise = null;

/**
 * Returns all known problem IDs, cached in Redis (10 min TTL) with in-memory fallback
 * and single-flight deduplication so concurrent requests don't stampede listDocuments().
 */
async function getAllProblemIds() {
  const now = Date.now();
  if (memProblemIds && now < memProblemIdsExpiresAt) {
    return memProblemIds;
  }

  if (redisClient) {
    try {
      const cached = await redisClient.get(PROBLEM_IDS_KEY);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed) && parsed.length > 0) {
          memProblemIds = parsed;
          memProblemIdsExpiresAt = now + PROBLEM_TTL_SECONDS * 1000;
          return parsed;
        }
      }
    } catch (err) {
      console.warn("[problemCache] Redis read failed for problems:ids:", err.message);
    }
  }

  if (pendingIdsPromise) {
    return pendingIdsPromise;
  }

  pendingIdsPromise = (async () => {
    try {
      let docRefs = await db.collection("problems").listDocuments();
      if (docRefs.length === 0) {
        docRefs = await db.collection("problem_testcases").listDocuments();
      }
      const ids = docRefs.map((ref) => ref.id);
      if (ids.length === 0) {
        throw new Error("No problems found in the database");
      }

      memProblemIds = ids;
      memProblemIdsExpiresAt = Date.now() + PROBLEM_TTL_SECONDS * 1000;

      if (redisClient) {
        await redisClient
          .set(PROBLEM_IDS_KEY, JSON.stringify(ids), "EX", PROBLEM_TTL_SECONDS)
          .catch(() => {});
      }

      return ids;
    } finally {
      pendingIdsPromise = null;
    }
  })();

  return pendingIdsPromise;
}

/**
 * Picks a random problem ID using the cached ID list, avoiding `excludeId` when multiple exist.
 */
async function getRandomProblemId(excludeId = null) {
  const ids = await getAllProblemIds();
  const candidates =
    excludeId && ids.length > 1 ? ids.filter((id) => id !== excludeId) : ids;
  return candidates[Math.floor(Math.random() * candidates.length)];
}

/**
 * Builds and caches sanitized problem payload (hiddenTestCases NEVER included).
 */
async function getCachedProblem(problemId) {
  const cacheKey = `problem:${problemId}`;

  if (redisClient) {
    try {
      const cached = await redisClient.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch (err) {
      console.warn(`[problemCache] Redis read failed for ${cacheKey}:`, err.message);
    }
  }

  const [problemSnap, testcasesSnap] = await Promise.all([
    db.collection("problems").doc(problemId).get(),
    db.collection("problem_testcases").doc(problemId).get(),
  ]);

  if (!problemSnap.exists && !testcasesSnap.exists) {
    return null;
  }

  const problemData = problemSnap.exists ? problemSnap.data() : {};
  const rawCases = testcasesSnap.exists ? testcasesSnap.data().sampleTestCases ?? [] : [];
  const sampleTestCases = rawCases.map((tc) => ({
    input: tc.input ?? "",
    output: tc.output ?? "",
    structuredInput: tc.structuredInput ?? tc.structured_input ?? null,
    explanation: tc.explanation ?? tc.explaination ?? "",
  }));

  const rawDifficulty = problemData.difficulty ?? "Easy";
  const difficulty =
    rawDifficulty.charAt(0).toUpperCase() + rawDifficulty.slice(1).toLowerCase();

  const assembled = {
    id: problemId,
    title: problemData.title ?? problemId,
    difficulty,
    rating: problemData.rating ?? 0,
    topic: problemData.topic ?? "",
    description: problemData.description ?? "",
    constraints: problemData.constraints ?? {},
    inputFormat: problemData.inputFormat ?? [],
    outputFormat: problemData.outputFormat ?? [],
    sampleTestCases,
  };

  if (redisClient) {
    await redisClient
      .set(cacheKey, JSON.stringify(assembled), "EX", PROBLEM_TTL_SECONDS)
      .catch(() => {});
  }

  return assembled;
}

/**
 * Returns cached lightweight summary list of all problems for Practice picker.
 */
async function getCachedProblemsList() {
  if (redisClient) {
    try {
      const cached = await redisClient.get(PROBLEM_LIST_KEY);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch (_) {}
  }

  const snap = await db.collection("problems").get();
  if (snap.empty) return [];

  const diffOrder = { Easy: 0, Medium: 1, Hard: 2 };
  const problems = snap.docs.map((doc) => {
    const data = doc.data();
    const rawDifficulty = data.difficulty ?? "Easy";
    const difficulty =
      rawDifficulty.charAt(0).toUpperCase() + rawDifficulty.slice(1).toLowerCase();
    return {
      id: doc.id,
      title: data.title ?? doc.id,
      difficulty,
      topic: data.topic ?? "",
      rating: data.rating ?? 0,
    };
  });

  problems.sort((a, b) => {
    const dA = diffOrder[a.difficulty] ?? 99;
    const dB = diffOrder[b.difficulty] ?? 99;
    if (dA !== dB) return dA - dB;
    return a.title.localeCompare(b.title);
  });

  if (redisClient) {
    await redisClient
      .set(PROBLEM_LIST_KEY, JSON.stringify(problems), "EX", PROBLEM_TTL_SECONDS)
      .catch(() => {});
  }

  return problems;
}

module.exports = {
  getAllProblemIds,
  getRandomProblemId,
  getCachedProblem,
  getCachedProblemsList,
};
