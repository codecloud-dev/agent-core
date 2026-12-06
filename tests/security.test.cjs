/* @mox/agent-core 安全修复回归测试
 * 覆盖：① NaN 护栏参数静默失效；② redact 循环引用栈溢出；
 *       ③ guardExecute 对 high 级未拦截；④ __proto__ 原型链绕过工具分级。
 */
const assert = require('assert');
const path = require('path');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}
function eq(name, a, b) { ok(name + ' (=' + JSON.stringify(b) + ')', a === b, 'got ' + JSON.stringify(a)); }
async function rejects(name, fn) {
  try { await fn(); ok(name, false, '未抛错'); return null; }
  catch (e) { ok(name, true); return e; }
}

(async () => {
  const m = require(path.join(__dirname, '..', '_bundle.cjs'));

  console.log('\n[S1] NaN 护栏参数：必须 fail-closed，不再静默放行');
  {
    const store = new m.MemoryStorage();
    const e = await rejects('checkDailyGate(defaultCap=NaN) 抛错', () => m.checkDailyGate({ storage: store, defaultCap: NaN }));
    ok('错误信息指明 defaultCap', !!e && /defaultCap/.test(e.message), e && e.message);
    const raw = await store.getJSON('agent:gate');
    ok('未写入含 NaN 的闸门状态', raw == null || Number.isFinite(raw.cap), JSON.stringify(raw));

    let executed = 0;
    const exec = { async execute() { executed++; return { ok: true, summary: 'ok' }; } };
    await rejects('guardExecute(defaultCap=Infinity) 抛错', () => m.guardExecute({ storage: new m.MemoryStorage(), defaultCap: Infinity, executor: exec }, 'add_credits', {}));
    eq('非法上限下执行器未被调用', executed, 0);
    await rejects('guardExecute(defaultCap="30") 抛错', () => m.guardExecute({ storage: new m.MemoryStorage(), defaultCap: '30', executor: exec }, 'add_credits', {}));
    eq('字符串上限下执行器未被调用', executed, 0);

    const s2 = new m.MemoryStorage();
    await rejects('bumpDailyGate(defaultCap=NaN) 抛错', () => m.bumpDailyGate({ storage: s2, defaultCap: NaN }));
    eq('旧 API 也未落盘 NaN cap', await s2.getJSON('agent:gate'), null);

    // QuotaLimits 各项 NaN 原来因 truthy 为假被跳过检查，现在必须抛错。
    const qs = new m.MemoryStorage();
    const badLimits = [
      ['globalDaily', { globalDaily: NaN }],
      ['maxStepsPerRun', { maxStepsPerRun: NaN }],
      ['maxTokensPerRun', { maxTokensPerRun: NaN }],
      ['maxTokensTotal', { maxTokensTotal: NaN }],
      ['maxConsecutiveFailures', { maxConsecutiveFailures: NaN }],
      ['failureBackoffMinutes', { failureBackoffMinutes: NaN }],
      ['windowMinutes', { windowMinutes: NaN, windowMax: 2 }],
      ['windowMax', { windowMinutes: 5, windowMax: NaN }],
      ['perToolDaily', { perToolDaily: { pay: NaN } }],
    ];
    for (const [name, limits] of badLimits) {
      const err = await rejects(`checkQuota(limits.${name}=NaN) 抛错`, () => m.checkQuota({ storage: qs, limits }, { tool: 'pay', runId: 'r', step: 1, tokens: 1 }));
      ok(`错误指向 limits.${name}`, !!err && err.message.includes(`limits.${name}`), err && err.message);
    }
    const e3 = await rejects('checkQuota(ctx.tokens=NaN) 抛错', () => m.checkQuota({ storage: qs, limits: { maxTokensPerRun: 10 } }, { tool: 'pay', runId: 'r', tokens: NaN }));
    ok('错误指向 ctx.tokens', !!e3 && e3.message.includes('ctx.tokens'), e3 && e3.message);
    await rejects('commitQuota(ctx.tokens=NaN) 抛错', () => m.commitQuota({ storage: qs, limits: { maxTokensPerRun: 10 } }, { tool: 'pay', runId: 'r', tokens: NaN }));

    // 合法配置不回归。
    const g = await m.checkDailyGate({ storage: new m.MemoryStorage(), defaultCap: 2 });
    eq('合法 defaultCap=2 仍生效', g.cap, 2);
    eq('合法 defaultCap=2 剩余正确', g.remain, 2);
    const c = await m.checkQuota({ storage: qs, limits: { maxStepsPerRun: 1 } }, { tool: 'pay', runId: 'r', step: 1 });
    eq('合法 maxSteps 仍拦截', c.allowed, false);
    eq('命中 gate=maxSteps', c.gate, 'maxSteps');
  }

  console.log('\n[S2] redact 循环引用：不再栈溢出');
  {
    const cyc = { token: 'ghp_secret', safe: 'ok' };
    cyc.self = cyc;
    const out = m.redact(cyc);
    eq('自环对象返回占位符', out.self, '[Circular]');
    eq('环旁敏感字段仍被脱敏', out.token, '[REDACTED]');
    eq('安全字段保留', out.safe, 'ok');

    const arr = ['x'];
    arr.push(arr);
    const outArr = m.redact(arr);
    eq('数组自环返回占位符', outArr[1], '[Circular]');
    eq('数组普通元素保留', outArr[0], 'x');

    const a = { name: 'a' }, b = { name: 'b' };
    a.toB = b; b.toA = a;
    const outAB = m.redact(a);
    eq('互环 A→B→A 被截断', outAB.toB.toA, '[Circular]');

    const shared = { password: 'p' };
    const outShared = m.redact({ x: shared, y: shared });
    eq('共享引用 x 正常脱敏', outShared.x.password, '[REDACTED]');
    eq('共享引用 y 正常脱敏', outShared.y.password, '[REDACTED]');

    let deep = { end: true };
    for (let i = 0; i < 100; i++) deep = { next: deep };
    let outDeep = null, threw = false;
    try { outDeep = m.redact(deep); } catch { threw = true; }
    ok('100 层嵌套不抛栈溢出', !threw);
    let node = outDeep;
    while (node && typeof node.next === 'object') node = node.next;
    eq('超深嵌套由 MAX_DEPTH 兜底', node && node.next, '[MaxDepth]');
  }

  console.log('\n[S3] guardExecute 高危动作：直传 high 也必须拦截');
  {
    const store = new m.MemoryStorage();
    let executed = 0;
    const exec = { async execute(action) { executed++; return { ok: true, summary: 'executed ' + action }; } };
    const deps = { storage: store, executor: exec, defaultCap: 30 };

    const high = await m.guardExecute(deps, 'ban_user', { id: 1 }, { tier: 'high' });
    eq('high 直传 blocked=true', high.blocked, true);
    eq('high 直传 ok=false', high.ok, false);
    eq('high 直传 simulated=false', high.simulated, false);
    eq('执行器未被调用', executed, 0);
    eq('高危未消耗熔断额度', await store.getJSON('agent:gate'), null);

    const r2 = await m.guardExecute({ ...deps, remediationTier: { dangerous_op: 'high' } }, 'dangerous_op', {});
    eq('remediationTier 映射 high 也被拦截', r2.blocked, true);
    eq('执行器仍未被调用', executed, 0);

    // 熔断已满时 high 仍返回高危拦截（high 分支优先，不依赖上层批准门）。
    await store.setJSON('agent:gate', { date: '2099-01-01', count: 30, cap: 30 });
    const r3 = await m.guardExecute(deps, 'ban_user', {}, { tier: 'high' });
    ok('高危拦截不依赖熔断状态', /高危/.test(r3.summary), r3.summary);

    // 既有 mid/low 契约不变。
    const s2 = new m.MemoryStorage();
    const calls = [];
    const deps2 = { storage: s2, executor: { async execute(a) { calls.push(a); return { ok: true, summary: 'ok' }; } }, defaultCap: 30 };
    const mid = await m.guardExecute(deps2, 'add_credits', {}, { tier: 'mid' });
    eq('mid 仍真实执行', mid.simulated, false);
    eq('mid 执行器被调用', calls.length, 1);
    eq('mid 计费 1 次', (await s2.getJSON('agent:gate')).count, 1);
    const low = await m.guardExecute(deps2, 'memory_save', {}, { tier: 'low' });
    eq('low 仍真实执行', low.simulated, false);
    eq('low 执行器被调用', calls.length, 2);
    eq('low 不计费', (await s2.getJSON('agent:gate')).count, 1);
  }

  console.log('\n[S4] __proto__ 原型链：不再绕过工具分级');
  {
    eq('__proto__ 工具名 → 安全默认 mid', m.getToolTier(m.defaultToolTier, '__proto__'), 'mid');
    eq('constructor 工具名 → mid', m.getToolTier(m.defaultToolTier, 'constructor'), 'mid');
    eq('toString 工具名 → mid', m.getToolTier(m.defaultToolTier, 'toString'), 'mid');
    eq('空 policy 的 __proto__ → mid', m.getToolTier({}, '__proto__'), 'mid');
    eq('非法白名单值 → mid', m.getToolTier({ evil: 'admin' }, 'evil'), 'mid');
    eq('合法 high 仍生效', m.getToolTier(m.defaultToolTier, 'ban_user'), 'high');

    const resolve = m.createCategoryPolicy();
    eq('原型链 category → fallback mid', resolve({ category: '__proto__' }), 'mid');
    eq('合法类别仍生效', resolve({ category: 'destructive' }), 'high');

    // remediationTier[action] 裸索引修复：observe 下 '__proto__' 必须按 mid 被模拟。
    const store = new m.MemoryStorage();
    await m.setShadowModeV2(store, 'observe');
    let executed = 0;
    const deps = { storage: store, executor: { async execute() { executed++; return { ok: true, summary: 'ok' }; } }, remediationTier: {} };
    const r = await m.guardExecute(deps, '__proto__', {});
    eq('影子模式下 __proto__ 动作按 mid 模拟', r.simulated, true);
    eq('执行器未被调用', executed, 0);

    const r2 = await m.guardExecute(deps, 'unknown_op', {}, { tier: 'constructor' });
    eq('脏 tier 回退 mid 并被模拟', r2.simulated, true);
    eq('执行器仍未被调用', executed, 0);
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试异常：', e); process.exit(1); });
