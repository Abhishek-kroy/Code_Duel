const express = require("express");
const router = express.Router();
const {
  getRandomProblemId,
  getCachedProblem,
  getCachedProblemsList,
} = require("../services/problemCache");

/**
 * GET /api/problems/all
 * Returns a Redis-cached lightweight list of all problems for Practice problem picker.
 */
router.get("/all", async (_req, res) => {
  try {
    const problems = await getCachedProblemsList();
    return res.status(200).json(problems);
  } catch (error) {
    console.error("[GET /api/problems/all] Error:", error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

/**
 * GET /api/problems/random?exclude=<problemId>
 * Selects a random problem ID from cached problems:ids (0 DB reads on hit) and returns cached metadata.
 */
router.get("/random", async (req, res) => {
  try {
    const excludeId = typeof req.query.exclude === "string" ? req.query.exclude.trim() : null;
    const randomId = await getRandomProblemId(excludeId);
    const problem = await getCachedProblem(randomId);

    if (!problem) {
      return res.status(404).json({ error: "Problem data not found", problemId: randomId });
    }

    return res.status(200).json(problem);
  } catch (error) {
    console.error("[GET /api/problems/random] Error:", error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

/**
 * GET /api/problems/:problemId
 * Returns Redis-cached problem metadata + public sampleTestCases (hiddenTestCases never included).
 */
router.get("/:problemId", async (req, res) => {
  const { problemId } = req.params;

  try {
    const problem = await getCachedProblem(problemId);
    if (!problem) {
      return res.status(404).json({ error: "Problem not found", problemId });
    }
    return res.status(200).json(problem);
  } catch (error) {
    console.error(`[GET /api/problems/${problemId}] Error:`, error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

module.exports = router;
