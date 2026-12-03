/* @mox/agent-core 扩展能力测试：按类别分级 / 多维配额 / 脱敏 / handoff / trace / dryrun */
const assert = require('assert');
const path = require('path');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}
function eq(name, a, b) { ok(name + ' (=' + JSON.stringify(b) + ')', a === b, 'got ' + JSON.stringify(a)); }

class MemStorage {
  constructor() { this.m = new Map(); }
  async getJSON(k) { const v = this.m.get(k); return v == null ? null : JSON.parse(v); }
  async setJSON(k, v) { this.m.set(k, JSON.stringify(v)); }
  async compareAndSwapJSON(k, e, n) {
    const raw = this.m.get(k); let cur = null;
    if (raw != null) { try { cur = JSON.parse(raw); } catch { return false; } }
    if (JSON.stringify(cur) !== JSON.stringify(e)) return false;
    this.m.set(k, JSON.stringify(n)); return true;
  }
  async delete(k) { this.m.delete(k); }
  async listKeys(p) { const ks = [...this.m.keys()]; return p ? ks.filter(k => k.startsWith(p)) : ks; }
}

(async () => {
  const m = require(path.join(__dirname, '..', '_bundle.cjs'));

  console.log('\n[E1] 按类别分级（通用化）');
  const resolve = m.createCategoryPolicy();
  eq('readonly → low', resolve({ category: 'readonly' }), 'low');
  eq('write → mid', resolve({ category: 'write' }), 'mid');
  eq('destructive → high', resolve({ category: 'destructive' }), 'high');
  eq('exec → high', resolve({ category: 'exec' }), 'high');
  eq('未标注 → fallback mid', resolve(undefined), 'mid');
  const custom = m.createCategoryPolicy({ write: 'low' }, 'high');
  eq('覆盖 write→low', custom({ category: 'write' }), 'low');
  eq('未标注 → 自定义 fallback high', custom(undefined), 'high');

  console.log('\n[E2] 视角可配置');
  const think = { goal: 'g', assumptions: [], checks: [], perspectives: { 正确性: 'ok', 性能: 'ok' } };
  eq('自定义视角齐全 → []', m.missingPerspectives(think, ['正确性', '性能']).length, 0);
  eq('缺省视角 → 用默认四视角（缺4）', m.missingPerspectives(think).length, 4);
  eq('required=[] → 不校验', m.missingPerspectives(think, []).length, 0);
  eq('emptyPerspectives 生成骨架', Object.keys(m.emptyPerspectives(['A', 'B'])).join(','), 'A,B');

  console.log('\n[E3] dryrun 影子模式');
  const st = new MemStorage();
  await m.setShadowModeV2(st, 'dryrun');
  eq('getShadowMode → dryrun', await m.getShadowMode(st), 'dryrun');
  eq('旧布尔 isShadowMode 兼容', await m.isShadowMode(st), true);
  const calls = [];
  const executor = { async execute(tool, args) { calls.push(tool); return { ok: true, summary: 'ok' }; } };
  const deps = { storage: st, executor, defaultCap: 30 };
  const low = await m.guardExecute(deps, 'memory_save', {}, { tier: 'low' });
  eq('dryrun 下低危仍真实执行', low.simulated, false);
  eq('执行器被调用1次', calls.length, 1);
  const mid = await m.guardExecute(deps, 'add_credits', {}, { tier: 'mid' });
  eq('dryrun 下中危被模拟', mid.simulated, true);
  eq('执行器未被再调用', calls.length, 1);
  const lowMut = await m.guardExecute(deps, 'delete_file', {}, { tier: 'low', mutation: true });
  eq('dryrun 下 low+mutation 也被模拟', lowMut.simulated, true);

  console.log('\n[E4] 多维配额：per-tool / 滑动窗口 / token / 失败退避');
  const s2 = new MemStorage();
  const qd = { storage: s2, limits: { perToolDaily: { pay: 2 }, maxStepsPerRun: 3, maxTokensPerRun: 10, maxTokensTotal: 20, windowMinutes: 60, windowMax: 2, maxConsecutiveFailures: 2, failureBackoffMinutes: 5 } };
  const c1 = await m.checkQuota(qd, { tool: 'pay', runId: 'r1', step: 0, tokens: 5 });
  eq('首次 check 放行', c1.allowed, true);
  await m.commitQuota(qd, { tool: 'pay', runId: 'r1', tokens: 5 });
  const c2 = await m.checkQuota(qd, { tool: 'pay', runId: 'r1', step: 1, tokens: 5 });
  eq('第二次 check 放行', c2.allowed, true);
  await m.commitQuota(qd, { tool: 'pay', runId: 'r1', tokens: 5 });
  const c3 = await m.checkQuota(qd, { tool: 'pay', runId: 'r1', step: 2, tokens: 1 });
  eq('per-tool 配额满 → 拦截', c3.allowed, false);
  eq('命中 gate=perTool', c3.gate, 'perTool');
  const c4 = await m.checkQuota(qd, { tool: 'pay', runId: 'r1', step: 5, tokens: 1 });
  eq('maxSteps 也生效', c4.allowed, false);
  const c5 = await m.checkQuota(qd, { tool: 'other', runId: 'r1', step: 0, tokens: 11 });
  eq('单 run token 超限', c5.allowed, false);
  eq('命中 gate=tokenRun', c5.gate, 'tokenRun');
  await m.recordFailure(qd, 'flaky');
  await m.recordFailure(qd, 'flaky');
  const c6 = await m.checkQuota(qd, { tool: 'flaky', runId: 'r1', step: 0 });
  eq('连续失败2次 → 退避拦截', c6.allowed, false);
  eq('命中 gate=backoff', c6.gate, 'backoff');

  console.log('\n[E5] 脱敏中间件');
  const secret = { token: 'ghp_abc123', nested: { password: 'hunter2', phone: '13800138000', safe: 'ok' } };
  const red = m.redact(secret);
  eq('token 被脱敏', red.token, '[REDACTED]');
  eq('嵌套 password 被脱敏', red.nested.password, '[REDACTED]');
  eq('手机号被脱敏', red.nested.phone, '[REDACTED]');
  eq('安全字段保留', red.nested.safe, 'ok');
  // 回归：同一密钥在同一个字符串里出现多次时，必须全部脱敏，不能只脱第一处。
  const multi = m.redact({ log: '联系 13800138000 或 13800138000' });
  ok('字符串内多次出现的敏感值全部脱敏', !String(multi.log).includes('13800138000'), 'got ' + multi.log);

  console.log('\n[E6] 多 Agent handoff');
  const s3 = new MemStorage();
  const h = m.createHandoff({ to: 'agent-b', reason: '需要代码审查', payload: { diff: '...' }, completedSteps: ['test'] });
  ok('handoff 自带时间戳', !!h.at);
  const id = await m.sendHandoff(s3, h);
  const list = await m.listHandoffs(s3, 'agent-b');
  eq('收到1条 handoff', list.length, 1);
  const got = await m.consumeHandoff(s3, 'agent-b', id);
  eq('取到的 payload 正确', got.payload.diff, '...');
  eq('消费后 list 为空', (await m.listHandoffs(s3, 'agent-b')).length, 0);

  console.log('\n[E7] Trace 回放');
  const r = new m.TraceRecorder('trace-1', { model: 'x' });
  r.record({ action: 'think', reasoning: { goal: 'g', assumptions: [], checks: [], perspectives: { A: 'ok' } } });
  r.record({ action: 'call', tool: 'search', args: { q: 'x' } });
  r.record({ action: 'reflect', verdict: '可行', side_effects: [], better_way: '', confidence: 0.9 });
  r.record({ action: 'answer', text: 'done' });
  const trace = r.dump();
  eq('trace 4 步', trace.steps.length, 4);
  eq('slice(2) 2 步', r.slice(2).steps.length, 2);
  const restored = m.TraceRecorder.from(trace);
  eq('from() 恢复步数', restored.length, 4);
  const rendered = m.renderTrace(trace);
  ok('renderTrace 含 think 卡', rendered.includes('🧠 think'));
  ok('renderTrace 含 reflect 卡', rendered.includes('🪞 reflect'));

  console.log('\n[E8] ReflectGate 图中间件');
  const m1 = m.reflectMiddleware({ pending: false, afterMutation() { this.pending = true; }, onReflect() { this.pending = false; }, get isPending() { return this.pending; } });
  m1.afterNode('call', { __mutation: true });
  eq('带 mutation → pending', m1.beforeAnswer('answer'), 'reflect');
  m1.afterNode('reflect', {});
  eq('reflect 后放行', m1.beforeAnswer('answer'), null);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
