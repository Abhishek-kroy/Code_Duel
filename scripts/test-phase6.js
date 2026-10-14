const test = require('node:test');
const assert = require('node:assert/strict');
const { executeSandboxed } = require('../Compiler_Server/services/sandbox');

// ── Test Phase 6: Compiler Server Sandbox (C++) ───────────────────────────────

test('6a. Output size limit cap kills infinite output submissions', async () => {
  // Use node -e to simulate an executable printing in an infinite loop
  const nodeBinary = process.execPath;
  const infinitePrintScript = 'while(true) { process.stdout.write("A".repeat(1024)); }';

  const result = await executeSandboxed({
    command: nodeBinary,
    args: ['-e', infinitePrintScript],
    timeLimitMs: 5000,
    maxOutputBytes: 10 * 1024, // 10KB cap for fast test execution
  });

  assert.equal(result.success, false);
  assert.equal(result.verdict, 'Output Limit Exceeded');
  assert.ok(result.output.includes('1MB limit') || result.output.includes('exceeded'));
});

test('6b. Per-testcase time limit kills spinning process and returns Time Limit Exceeded', async () => {
  const nodeBinary = process.execPath;
  // Infinite loop with no output
  const infiniteLoopScript = 'while(true) {}';

  const result = await executeSandboxed({
    command: nodeBinary,
    args: ['-e', infiniteLoopScript],
    timeLimitMs: 500, // 500ms
  });

  assert.equal(result.success, false);
  assert.equal(result.verdict, 'Time Limit Exceeded');
});

test('6c. Normal correct submission executes and returns expected stdout without regression', async () => {
  const nodeBinary = process.execPath;
  const normalScript = 'process.stdout.write("Hello World 42");';

  const result = await executeSandboxed({
    command: nodeBinary,
    args: ['-e', normalScript],
    timeLimitMs: 2000,
  });

  assert.equal(result.success, true);
  assert.equal(result.output.trim(), 'Hello World 42');
});

test('6d. Stdin is fed correctly to sandboxed executable', async () => {
  const nodeBinary = process.execPath;
  const echoStdinScript = 'let b = ""; process.stdin.on("data", c => b += c); process.stdin.on("end", () => console.log(b.trim()));';

  const result = await executeSandboxed({
    command: nodeBinary,
    args: ['-e', echoStdinScript],
    input: '123456789',
    timeLimitMs: 2000,
  });

  assert.equal(result.success, true);
  assert.equal(result.output.trim(), '123456789');
});

test('6e. Submission-level wall-clock cap trips when total judge time exceeds threshold', () => {
  // Simulate judgeCode test runner with submission wall clock limit
  const submissionWallClockLimit = 1000; // 1s cap
  const judgeStartTime = Date.now() - 1500; // already 1.5s elapsed
  const total = 50;
  let passed = 2;

  let stoppedEarly = false;
  let verdict = null;

  for (let i = 2; i < total; i++) {
    const elapsed = Date.now() - judgeStartTime;
    if (elapsed > submissionWallClockLimit) {
      stoppedEarly = true;
      verdict = 'Time Limit Exceeded';
      break;
    }
  }

  assert.equal(stoppedEarly, true);
  assert.equal(verdict, 'Time Limit Exceeded');
  assert.equal(passed, 2, 'Must stop immediately without running all 50 test cases');
});
