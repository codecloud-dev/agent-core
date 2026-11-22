/* @mox/agent-core 可观测性（OTel 风格）测试
 * 覆盖：默认 no-op 零副作用、注入 tracer 收到 invoke/节点 span、
 *       span 状态与属性、错误记录、tracer 抛错不影响图执行、全局注入点。
 */
const assert = require('assert');
const path = require('path');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}
function eq(name, a, b) { ok(name + ' (=' + JSON.stringify(b) + ')', a === b, 'got ' + JSON.stringify(a)); }

function makeTracer() {
  const spans = [];
  const tracer = {
    startSpan(name, opts) {
      const s = {
        name,
        attrs: { ...(opts && opts.attributes ? opts.attributes : {}) },
        parent: opts && opts.parent ? opts.parent.name : undefined,
        events: [], exceptions: [], status: null, ended: false,
        setAttribute(k, v) { this.attrs[k] = v; return this; },
        setAttributes(a) { Object.assign(this.attrs, a); return this; },
        addEvent(n, a) { this.events.push([n, a]); return this; },
        recordException(e) { this.exceptions.push(e); return this; },
        setStatus(st) { this.status = st; return this; },
        end() { this.ended = true; },
        isRecording() { return true; },
      };
      spans.push(s);
      return s;
    },
  };
  return { tracer, spans };
}

(async () => {
  const m = require(path.join(__dirname, '..', '_bundle.cjs'));

  console.log('\n[T1] 默认 no-op：不注入任何 telemetry 也能正常跑图');
  {
    const g = new m.StateGraph();
    g.addNode('a', (s) => ({ v: s.v + 1 })).addEdge('a', '__end__').setEntry('a');
    const run = await g.compile().invoke({ v: 0 });
    eq('status=done', run.status, 'done');
    eq('v=1', run.state.v, 1);
  }

  console.log('\n[T2] 注入 tracer：收到 1 个 invoke + 每节点 1 个 span');
  {
    const { tracer, spans } = makeTracer();
    const g = new m.StateGraph();
    g.addNode('a', (s) => ({ v: s.v + 1 }))
      .addNode('b', (s) => ({ v: s.v + 1 }))
      .addEdge('a', 'b').addEdge('b', '__end__').setEntry('a');
    const run = await g.compile({ telemetry: { tracer: () => tracer } }).invoke({ v: 0 });
    eq('status=done', run.status, 'done');
    eq('span 数量 = 3（invoke + 2 节点）', spans.length, 3);
    eq('根 span 名', spans[0].name, 'agent.graph.invoke');
    ok('节点 span 名', spans[1].name === 'agent.graph.node' && spans[2].name === 'agent.graph.node');
    ok('节点 span 挂 invoke 下', spans[1].parent === 'agent.graph.invoke' && spans[2].parent === 'agent.graph.invoke');
    ok('根 span 有 run_id', typeof spans[0].attrs[m.SEM.RUN_ID] === 'string');
    eq('节点 a 的 step=0', spans[1].attrs[m.SEM.STEP], 0);
    eq('节点 b 的 step=1', spans[2].attrs[m.SEM.STEP], 1);
    ok('所有 span 都 end', spans.every((s) => s.ended));
    ok('根 span 状态 OK', spans[0].status && spans[0].status.code === 'OK');
    ok('根 span 带 status/steps/checkpoint 属性',
      spans[0].attrs[m.SEM.STATUS] === 'done' && spans[0].attrs[m.SEM.STEPS] === 2 &&
      typeof spans[0].attrs[m.SEM.CHECKPOINT] === 'string');
  }

  console.log('\n[T3] 节点抛错：node span 记 ERROR + exception，根 span 也 ERROR');
  {
    const { tracer, spans } = makeTracer();
    const g = new m.StateGraph();
    g.addNode('boom', () => { throw new Error('kaboom'); })
      .addEdge('boom', '__end__').setEntry('boom');
    const run = await g.compile({ telemetry: { tracer: () => tracer } }).invoke({});
    eq('status=error', run.status, 'error');
    const nodeSpan = spans.find((s) => s.name === 'agent.graph.node');
    ok('node span ERROR', nodeSpan.status && nodeSpan.status.code === 'ERROR');
    eq('记录了异常', nodeSpan.exceptions.length, 1);
    ok('根 span ERROR', spans[0].status && spans[0].status.code === 'ERROR');
    ok('根 span status=error', spans[0].attrs[m.SEM.STATUS] === 'error');
  }

  console.log('\n[T4] tracer 抛错不影响图执行');
  {
    const badTracer = {
      startSpan() { throw new Error('telemetry down'); },
    };
    const g = new m.StateGraph();
    g.addNode('a', (s) => ({ v: s.v + 7 })).addEdge('a', '__end__').setEntry('a');
    const run = await g.compile({ telemetry: { tracer: () => badTracer } }).invoke({ v: 0 });
    eq('status=done', run.status, 'done');
    eq('v=7', run.state.v, 7);
  }

  console.log('\n[T5] 全局注入点与恢复 no-op');
  {
    const { tracer, spans } = makeTracer();
    m.setGlobalTelemetry({ tracer: () => tracer });
    const g = new m.StateGraph();
    g.addNode('a', (s) => ({ v: s.v + 1 })).addEdge('a', '__end__').setEntry('a');
    await g.compile().invoke({ v: 0 });
    ok('全局 tracer 生效', spans.some((s) => s.name === 'agent.graph.invoke'));
    const before = spans.length;
    m.setGlobalTelemetry(undefined);
    await g.compile().invoke({ v: 0 });
    eq('恢复 no-op 后不再产生 span', spans.length, before);
  }

  console.log('\n[T6] noopTelemetry/noopTracer 可直接使用');
  {
    const s = m.noopTracer.startSpan('x');
    eq('noop span isRecording=false', s.isRecording(), false);
    s.setAttribute('k', 'v').setStatus({ code: 'OK' }).end();
    ok('noopTelemetry.tracer 返回 tracer', !!m.noopTelemetry.tracer('y'));
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试异常：', e); process.exit(1); });
