const { db } = require("./firebaseAdmin");

/**
 * Saves a detailed submission record to Firestore.
 *
 * Persists to:
 * 1. Global "submissions" collection (for global inspection/stats)
 * 2. User subcollection "users/{userId}/(privateSubmissions|publicSubmissions)"
 *
 * Document shape:
 *   {
 *     userId,        // Firebase Auth UID
 *     problemId,     // e.g. "maximum-pair-sum"
 *     roomId,        // Room ID of the duel match
 *     matchId,       // Match ID (or roomId)
 *     matchType,     // 'public' | 'private'
 *     code,          // Source code submitted
 *     language,      // 'cpp' | 'python' | 'c' | 'java'
 *     verdict,       // "Accepted" | "Wrong Answer" | "Time Limit Exceeded" | …
 *     status,        // normalised token (accepted, wrong_answer, tle, etc.)
 *     passed,        // number of test cases passed
 *     total,         // total test cases
 *     submitCount,   // submission attempt number for player
 *     executionTime, // runtime execution time in ms
 *     compileError,  // compile error details if any
 *     submittedAt    // Firestore server timestamp
 *   }
 *
 * Returns the new document ID.
 */
async function saveSubmission({
    userId,
    problemId,
    roomId = null,
    matchId = null,
    matchType = "public",
    code = "",
    language = "cpp",
    verdict = "Wrong Answer",
    status = null,
    passed = 0,
    total = 0,
    submitCount = 1,
    executionTime = null,
    compileError = null,
}) {
    const { FieldValue } = require("firebase-admin/firestore");

    const record = {
        userId,
        problemId,
        roomId:        roomId || matchId || null,
        matchId:       matchId || roomId || null,
        matchType:     matchType === "private" ? "private" : "public",
        code:          code || "",
        language:      language || "cpp",
        verdict:       verdict || "Unknown",
        status:        status || verdict || "unknown",
        passed:        Number(passed) || 0,
        total:         Number(total) || 0,
        submitCount:   Number(submitCount) || 1,
        executionTime: executionTime != null ? Number(executionTime) : null,
        compileError:  compileError || null,
        submittedAt:   FieldValue.serverTimestamp(),
    };

    // 1. Save to global submissions collection
    const docRef = await db.collection("submissions").add(record);
    console.log(`[saveSubmission] saved ${docRef.id} to submissions — ${userId} / ${problemId} → ${verdict}`);

    // 2. Also save to user's subcollection for frontend profile & submissions page queries
    if (userId) {
        try {
            const subColl = record.matchType === "private" ? "privateSubmissions" : "publicSubmissions";
            await db.collection("users").doc(userId).collection(subColl).add(record);
            console.log(`[saveSubmission] mirrored to users/${userId}/${subColl}`);
        } catch (subErr) {
            console.warn(`[saveSubmission] Warning mirroring to user subcollection: ${subErr.message}`);
        }
    }

    return docRef.id;
}

module.exports = saveSubmission;

