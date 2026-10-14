const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const {
  toContainerPath,
  isDockerAvailable,
  getEffectiveSandboxMode,
  CONTAINER_CONFIGS,
} = require('../Compiler_Server/services/dockerManager');
const { executeSandboxed } = require('../Compiler_Server/services/sandbox');

// ── Test Phase 6: Docker Sandbox & Manager ────────────────────────────────────

test('6-docker-a. Path translation converts host temp subpaths to /temp paths', () => {
  const hostTemp = path.resolve(__dirname, '..', 'Compiler_Server', 'temp');
  const submissionId = 'a1b2c3d4-e5f6-7890-1234-567890abcdef';
  const hostFile = path.join(hostTemp, submissionId, 'main.cpp');

  const containerPath = toContainerPath(hostFile);
  assert.equal(containerPath, `/temp/${submissionId}/main.cpp`);
  assert.ok(!containerPath.includes('\\'), 'Container path must use Linux forward slashes');
});

test('6-docker-b. Container configurations exist for all supported languages', () => {
  const languages = ['cpp', 'c', 'python', 'java'];
  for (const lang of languages) {
    const config = CONTAINER_CONFIGS[lang];
    assert.ok(config, `Language config missing for ${lang}`);
    assert.ok(config.containerName.startsWith('codeduel-sandbox-'));
    assert.ok(config.image.length > 0);
  }
});

test('6-docker-c. getEffectiveSandboxMode respects process mode fallback', () => {
  const origMode = process.env.SANDBOX_MODE;
  process.env.SANDBOX_MODE = 'process';

  const mode = getEffectiveSandboxMode();
  assert.equal(mode, 'process');

  process.env.SANDBOX_MODE = origMode;
});

test('6-docker-d. executeSandboxed in fallback process mode executes safely', async () => {
  const nodeBinary = process.execPath;
  const script = 'process.stdout.write("Docker Seam Test OK");';

  const result = await executeSandboxed({
    command: nodeBinary,
    args: ['-e', script],
    timeLimitMs: 2000,
  });

  assert.equal(result.success, true);
  assert.equal(result.output.trim(), 'Docker Seam Test OK');
});

test('6-docker-e. Output capping triggers cleanly in sandbox interface', async () => {
  const nodeBinary = process.execPath;
  const floodScript = 'while(true) { process.stdout.write("X".repeat(512)); }';

  const result = await executeSandboxed({
    command: nodeBinary,
    args: ['-e', floodScript],
    timeLimitMs: 3000,
    maxOutputBytes: 4096, // 4KB cap
  });

  assert.equal(result.success, false);
  assert.equal(result.verdict, 'Output Limit Exceeded');
});
