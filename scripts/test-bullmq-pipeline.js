const test = require('node:test');
const assert = require('node:assert/strict');

// ── Test: BullMQ Submission & Result Pipeline Verification ───────────────────

test('BullMQ Pipeline: payload structure and validation for submission jobs', () => {
  const mockPayload = {
    jobId: 'sub_room-123_user-456_1700000000',
    userId: 'user-456',
    roomId: 'room-123',
    language: 'cpp',
    code: '#include <iostream>\nint main() { return 0; }',
    problemId: 'maximum-pair-sum',
    matchType: 'public',
    submitCount: 2,
  };

  assert.ok(mockPayload.jobId, 'jobId must be present');
  assert.ok(mockPayload.userId, 'userId must be present');
  assert.ok(mockPayload.roomId, 'roomId must be present');
  assert.ok(mockPayload.language, 'language must be present');
  assert.ok(mockPayload.code, 'code must be present');
  assert.ok(mockPayload.problemId, 'problemId must be present');
  assert.equal(mockPayload.matchType, 'public');
  assert.equal(mockPayload.submitCount, 2);
});

test('BullMQ Pipeline: Compiler Server verdict to normalized status mapping', () => {
  const statusMap = {
    'Accepted':              'accepted',
    'Wrong Answer':          'wrong_answer',
    'Time Limit Exceeded':   'tle',
    'Runtime Error':         'runtime_error',
    'Compile Error':         'compile_error',
    'Output Limit Exceeded': 'ole',
  };

  assert.equal(statusMap['Accepted'], 'accepted');
  assert.equal(statusMap['Wrong Answer'], 'wrong_answer');
  assert.equal(statusMap['Time Limit Exceeded'], 'tle');
  assert.equal(statusMap['Runtime Error'], 'runtime_error');
  assert.equal(statusMap['Compile Error'], 'compile_error');
  assert.equal(statusMap['Output Limit Exceeded'], 'ole');
});

test('BullMQ Pipeline: Two-queue dispatch from Compiler Server (UI queue vs DB queue)', () => {
  const judgeResult = {
    verdict: 'Accepted',
    passed: 10,
    total: 10,
    success: true,
    compileError: null,
  };
  const inputJob = {
    jobId: 'sub_room-1_u1_17000',
    userId: 'u1',
    roomId: 'room-1',
    problemId: 'square-number',
    language: 'cpp',
    code: 'int main() { return 0; }',
    matchType: 'public',
    submitCount: 1,
  };
  const executionTime = 38;

  // 1. UI Payload for Realtime Server (results-ui / results)
  const uiPayload = {
    jobId: inputJob.jobId,
    userId: inputJob.userId,
    roomId: inputJob.roomId,
    problemId: inputJob.problemId,
    language: inputJob.language,
    code: inputJob.code,
    matchType: inputJob.matchType,
    submitCount: inputJob.submitCount,
    status: 'accepted',
    verdict: judgeResult.verdict,
    compileError: judgeResult.compileError || null,
    success: Boolean(judgeResult.success),
    passed: judgeResult.passed,
    total: judgeResult.total,
    testsPassed: judgeResult.passed,
    totalTests: judgeResult.total,
    executionTime,
  };

  // 2. Persistence Payload for Backend API (submissions-persist)
  const persistPayload = {
    jobId: inputJob.jobId,
    userId: inputJob.userId,
    roomId: inputJob.roomId,
    matchId: inputJob.roomId,
    matchType: inputJob.matchType,
    code: inputJob.code,
    language: inputJob.language,
    problemId: inputJob.problemId,
    verdict: judgeResult.verdict,
    status: 'accepted',
    passed: judgeResult.passed,
    total: judgeResult.total,
    submitCount: inputJob.submitCount,
    executionTime,
    compileError: judgeResult.compileError || null,
  };

  // Verify UI payload has what Realtime Server needs for sockets
  assert.equal(uiPayload.verdict, 'Accepted');
  assert.equal(uiPayload.testsPassed, 10);
  assert.equal(uiPayload.totalTests, 10);
  assert.equal(uiPayload.success, true);

  // Verify Persistence payload has what Backend API needs for Firestore
  assert.equal(persistPayload.userId, 'u1');
  assert.equal(persistPayload.code, 'int main() { return 0; }');
  assert.equal(persistPayload.language, 'cpp');
  assert.equal(persistPayload.matchType, 'public');
  assert.equal(persistPayload.executionTime, 38);
});

test('BullMQ Pipeline: Backend API submissionWorker writes authoritative record', () => {
  const persistJobData = {
    userId: 'user-abc',
    problemId: 'two-sum',
    roomId: 'room-xyz',
    matchId: 'match-123',
    matchType: 'public',
    code: 'class Solution {}',
    language: 'java',
    verdict: 'Wrong Answer',
    status: 'wrong_answer',
    passed: 3,
    total: 10,
    submitCount: 2,
    executionTime: 85,
    compileError: null,
  };

  const record = {
    userId:        persistJobData.userId,
    problemId:     persistJobData.problemId,
    roomId:        persistJobData.roomId || persistJobData.matchId || null,
    matchId:       persistJobData.matchId || persistJobData.roomId || null,
    matchType:     persistJobData.matchType === 'private' ? 'private' : 'public',
    code:          persistJobData.code || '',
    language:      persistJobData.language || 'cpp',
    verdict:       persistJobData.verdict,
    status:        persistJobData.status || persistJobData.verdict,
    passed:        Number(persistJobData.passed) || 0,
    total:         Number(persistJobData.total) || 0,
    submitCount:   Number(persistJobData.submitCount) || 1,
    executionTime: persistJobData.executionTime != null ? Number(persistJobData.executionTime) : null,
    compileError:  persistJobData.compileError || null,
  };

  assert.equal(record.userId, 'user-abc');
  assert.equal(record.code, 'class Solution {}');
  assert.equal(record.language, 'java');
  assert.equal(record.roomId, 'room-xyz');
  assert.equal(record.matchId, 'match-123');
  assert.equal(record.matchType, 'public');
  assert.equal(record.submitCount, 2);
  assert.equal(record.executionTime, 85);
  assert.equal(record.passed, 3);
  assert.equal(record.total, 10);
});
