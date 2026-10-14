/**
 * Master test runner executing all production hardening phase test suites.
 * Uses Node's built-in node:test module.
 *
 * Run with: node scripts/test-all-phases.js
 */

console.log('⚔️ Running CodeDuel Production Hardening Test Suites (Phases 1-6)...');

require('./test-phase1');
require('./test-phase2');
require('./test-phase3');
require('./test-phase4');
require('./test-phase5');
require('./test-phase6');
require('./test-phase6-docker');

