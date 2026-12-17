const assert = require('node:assert/strict');
const {
  DurableRunLog,
  MemorySink,
} = require('../_bundle.cjs');

const log = new DurableRunLog(new MemorySink(), () => '2026-12-11T00:00:00.000Z');
const steps = ['tool:read', 'tool:write', 'final'];

log.intent('op-1', 'tool:read', 1, { path: 'a.txt' });
log.result('op-1', 'tool:read', 1, { bytes: 12 });
log.intent('op-1', 'tool:write', 1, { path: 'b.txt' });
log.terminal('op-1', 'failed', { reason: 'crash-before-write-result' });

const resumed = log.resume('op-1', steps);
assert.equal(resumed.status, 'failed');
assert.deepEqual(resumed.settledSteps, ['tool:read']);
assert.deepEqual(resumed.pendingSteps, ['tool:write', 'final']);
assert.equal(log.isIntentSettled('op-1', 'tool:read', 1), true);
assert.equal(log.isIntentSettled('op-1', 'tool:write', 1), false);

const jsonl = log.serialize();
assert.equal(jsonl.split('\n').length, 4);
const restored = DurableRunLog.fromJsonl(jsonl);
assert.deepEqual(restored.resume('op-1', steps).pendingSteps, ['tool:write', 'final']);

console.log('durable-run.test.cjs: ok');
