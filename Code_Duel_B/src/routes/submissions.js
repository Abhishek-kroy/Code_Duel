const express = require("express");
const router  = express.Router();
const { db }  = require("../config/firebase");
const { FieldValue } = require("firebase-admin/firestore");
const { authenticateToken } = require("../middlewares/auth");

/**
 * Subcollection helper.
 *
 * Submissions are stored at:
 *   users/{uid}/privateSubmissions/{submissionId}
 *   users/{uid}/publicSubmissions/{submissionId}
 *
 * Each document contains:
 *   { userId, problemId, matchId, matchType, code, language,
 *     verdict, passed, total, submitCount, submittedAt }
 */
function submissionsColl(uid, matchType) {
  const subColl = matchType === "private" ? "privateSubmissions" : "publicSubmissions";
  return db.collection("users").doc(uid).collection(subColl);
}

/**
 * GET /api/submissions?matchType=public|private&limit=<n>
 *
 * Returns the authenticated user's submissions for the given matchType,
 * newest first. Defaults to public if matchType is not provided.
 *
 * Expects Bearer ID token in Authorization header.
 */
router.get("/", authenticateToken, async (req, res) => {
  const userId = req.user.uid;
  const { limit: limitParam, matchType } = req.query;
  const limit = Math.min(parseInt(limitParam) || 50, 100);

  if (matchType && !["public", "private"].includes(matchType)) {
    return res.status(400).json({ error: "matchType must be 'public' or 'private'" });
  }

  function mapDoc(d, fallbackType) {
    const data = d.data();
    return {
      id:            d.id,
      userId:        data.userId,
      problemId:     data.problemId,
      roomId:        data.roomId    || data.matchId || null,
      matchId:       data.matchId   || data.roomId  || null,
      matchType:     data.matchType || fallbackType,
      code:          data.code      || null,
      language:      data.language  || null,
      verdict:       data.verdict,
      status:        data.status    || data.verdict || null,
      passed:        data.passed,
      total:         data.total,
      submitCount:   data.submitCount || 1,
      executionTime: data.executionTime ?? null,
      compileError:  data.compileError ?? null,
      submittedAt:   data.submittedAt?.toDate?.()?.toISOString() ?? null,
    };
  }

  try {
    let docs;

    if (matchType) {
      // Specific type requested
      const snap = await submissionsColl(userId, matchType).get();
      docs = snap.docs.map((d) => mapDoc(d, matchType));
    } else {
      // Return both public + private combined
      const [pubSnap, privSnap] = await Promise.all([
        submissionsColl(userId, "public").get(),
        submissionsColl(userId, "private").get(),
      ]);
      docs = [
        ...pubSnap.docs.map((d) => mapDoc(d, "public")),
        ...privSnap.docs.map((d) => mapDoc(d, "private")),
      ];
    }

    // Sort newest first
    docs.sort((a, b) => {
      if (!a.submittedAt) return 1;
      if (!b.submittedAt) return -1;
      return new Date(b.submittedAt) - new Date(a.submittedAt);
    });

    return res.status(200).json(docs.slice(0, limit));
  } catch (err) {
    console.error("[GET /api/submissions] Error:", err.message);
    return res.status(500).json({ error: "Internal server error", message: err.message });
  }
});

/**
 * POST /api/submissions
 *
 * Write a submission record to the appropriate user subcollection.
 * Called by the Compiler Server (or frontend) after a submission is graded.
 *
 * Body: {
 *   userId, problemId, matchId?, matchType, code, language,
 *   verdict, passed, total, submitCount
 * }
 *
 * Expects Bearer ID token in Authorization header.
 */
router.post("/", authenticateToken, async (req, res) => {
  const uid = req.user.uid;
  const {
    problemId,
    roomId    = null,
    matchId   = null,
    matchType = "public",
    code      = "",
    language  = "",
    verdict,
    status    = null,
    passed,
    total,
    submitCount = 1,
    executionTime = null,
    compileError  = null,
  } = req.body;

  if (!problemId || verdict === undefined || passed === undefined || total === undefined) {
    return res.status(400).json({
      error: "problemId, verdict, passed, total are required",
    });
  }

  if (!["public", "private"].includes(matchType)) {
    return res.status(400).json({ error: "matchType must be 'public' or 'private'" });
  }

  try {
    const submissionData = {
      userId:        uid,
      problemId,
      roomId:        roomId || matchId || null,
      matchId:       matchId || roomId || null,
      matchType,
      code:          code || "",
      language:      language || "cpp",
      verdict,
      status:        status || verdict,
      passed:        Number(passed) || 0,
      total:         Number(total) || 0,
      submitCount:   Number(submitCount) || 1,
      executionTime: executionTime != null ? Number(executionTime) : null,
      compileError:  compileError || null,
      submittedAt:   FieldValue.serverTimestamp(),
    };

    // 1. Write to user's matchType subcollection
    const docRef = await submissionsColl(uid, matchType).add(submissionData);

    // 2. Also write to global submissions collection for centralized lookup
    try {
      await db.collection("submissions").add(submissionData);
    } catch (globalErr) {
      console.warn(`[POST /api/submissions] Warning saving to global submissions: ${globalErr.message}`);
    }

    console.log(`[POST /api/submissions] Saved submission ${docRef.id} for user ${uid} (${matchType}) — verdict: ${verdict}`);
    return res.status(201).json({ id: docRef.id });
  } catch (err) {
    console.error("[POST /api/submissions] Error:", err.message);
    return res.status(500).json({ error: "Internal server error", message: err.message });
  }
});

module.exports = router;
