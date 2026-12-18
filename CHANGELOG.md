# 更新日志 · agent-core

> 格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

本文件记录**显著的**用户可见变更。琐碎的排版、内部重构、CI 微调不单独列条目；完整逐笔记录请看 [提交历史](../../commits/main) 与 [Releases](../../releases)。

## [1.3.3] - 2026-12-18

### 变更

- **通用化改造正式发布**：`createCategoryPolicy()` / `getTierByCategory()` 按 `readonly/write/destructive/network/exec` 类别分级，未知工具不再一律当中危；`defaultToolTier` 保留兼容。
- **影子模式双档**：`observe` 保持旧语义（只拦 mid），`dryrun` 对所有非只读动作（含标记 mutation 的 low）一律模拟，对标 Terraform plan。
- **四视角去硬编码**：`Perspective` / `ReflectVerdict` 改为 `string` + 可注入清单，默认视角仅作建议，i18n 不再被写死。

### 验证

- `npm test` 全量通过，扩展测试覆盖分类策略、dryrun 与自定义视角。

## [1.3.3] - 2026-12-18

### 新增 / 变更

- **通用化改造正式发布**：把此前写死电商/运营后台场景的抽象抬到 SDK 层。`createCategoryPolicy()` 按 `readonly/write/destructive/network/exec` 工具类别分级；影子模式分 `observe`（旧语义）与 `dryrun`（所有非只读动作一律模拟，对标 Terraform plan）；四视角 `Perspective` / `ReflectVerdict` 改为 `string` + 可注入视角清单。
- **多维配额、脱敏、交接与 Trace 回放**：`extensions.ts` 新增 `redact` / `withRedaction`、`createHandoff` / `sendHandoff` / `consumeHandoff`、`TraceRecorder` / `renderTrace`。
- **图引擎健壮性与存储扩展**：checkpoint id uuid 化、`appendIndex` CAS 重试、`pruneCheckpoints(ttlMs)`；`Storage` 增加可选 `delete()` / `listKeys(prefix)`，三个内置适配器全部实现。

### 验证

- `npm test` 全量入口通过；`extensions.test.cjs` 覆盖类别分级、dryrun 影子模式与可注入视角，`security.test.cjs` 覆盖类别策略守门。

## [1.3.2] - 2026-12-11

### 新增

- **Durable Run Core**：新增 `DurableRunLog` / `MemorySink`，以 append-only 事件流记录 `intent → result → terminal`。崩溃恢复时按 `operation + step + attempt` 去重，已结算的工具调用不会重复执行；`serialize()` / `fromJsonl()` 支持 JSONL 落盘与重建。新增独立回归测试并接入 `npm test` 全量入口。

### 调研依据

- 公开 agent harness 的 2026 需求集中在 durable run、operation 级恢复、工具意图先落盘、成本预算与可观测性；本批次先落地最小可验证的 durable core，不引入运行时或存储依赖。

## [1.3.1] - 2026-12-10

### 新增

- **可替换服务插槽 `ServiceSlots`**：对齐 moxsh-terminal 的 MFP Bundle 模型。官方实现通过 `registerDefault()` 作为默认 bundle 进入同一插槽表，第三方用 `provide()` 覆盖目标插槽，`revoke(owner)` 按后入先出恢复；`resolve()` / `ownerOf()` 供上层只认插槽 key。`market.official` 是唯一不可替换信任锚，`kernel.*` 不保留。新增零框架回归测试覆盖默认替换、多重覆盖逆序恢复与信任锚拒绝。

### 修复

- **护栏参数 NaN 静默失效**：`defaultCap` 与 `QuotaLimits` 各项数值改为 `Number.isFinite` 校验，非法配置 fail-closed 抛错，不再因 `NaN` 让熔断 / 配额闸悄悄放行；`ctx.tokens` / `ctx.step` 同样校验。
- **`redact()` 循环引用栈溢出**：加入 WeakSet 路径环检测与最大深度兜底，环形结构返回 `[Circular]` / `[MaxDepth]` 占位符，不再无限递归。
- **`guardExecute()` 高危动作未拦截**：函数内新增 `high` 拒绝分支，返回结构化 `blocked:true`，即使上层批准门漏拦也不会调用执行器；`mid`/`low` 契约不变。
- **`__proto__` 绕过工具分级**：分级取值改为自有属性检查 + `low`/`mid`/`high` 白名单，原型链属性与脏值统一回退安全默认 `mid`。

## [1.3.0] - 2026-12-06

### 新增

- **连续失败断路器**：新增 `CircuitBreaker`，支持失败阈值、熔断冷却与半开恢复，状态为 `closed / open / half-open`。时钟可注入，纯内存、零依赖。
- **StateGraph 静态环检测**：构图期用 DFS 检测无条件边构成的环并报出环路径，避免必然死循环的图进入执行；条件路由形成的动态循环仍由 `maxSteps` 兜底。

### 变更

- 文档版本同步至 `1.3.0`：README / README.en / 文档索引的发布状态、测试数与能力表与实测一致。

### 核验

- `redact()` 全量替换、零依赖注入式 Telemetry、OIDC provenance 发布配置均回归通过。

## [1.2.1] - 2026-12-03

### 修复

- **脱敏全量替换**：`redact()` 字符串值命中的敏感信息若在同一字符串中出现多次，此前只脱敏第一处，后续重复仍会泄露；现改为字面量全量替换（同时避免把值当正则解释）。同步把 lockfile 版本与 package.json 对齐。

## [1.2.0] - 2026-11-22

### 新增

- **零依赖可观测性**：新增 `Telemetry / Tracer / Span` 注入式接口与默认 no-op 实现，形状对齐 OpenTelemetry。不引入任何硬依赖，接入方可选接 OTel SDK 或自定义后端。
- `StateGraph` 执行自动产生 `agent.graph.invoke` 根跨度与每节点子跨度，携带 run_id、节点名、步数、状态、耗时等属性；节点异常记录为 `ERROR` 并记录异常。可用 `CompileOptions.telemetry` 注入，或用 `setGlobalTelemetry()` 全局注入。
- 可观测失败一律吞掉，不影响图执行；与既有 `observer` 事件流正交。

## [1.1.4] - 2026-11-21

### 变更

- 发布工作流用 `id-token: write` + `npm publish --provenance --access public` 签发 OIDC provenance；仅发布链路变更，包功能无变化。

## [1.1.3] - 2026-11-21

### 修复

- **构图期拦截静态边拼写错误**：`StateGraph.compile()` 现在会先校验所有静态边的起点/终点是否已注册，不等执行到一半才抛错，错误信息直接指出具体节点；补了构图期守门回归测试。
- 中英 README 的 guard 示例改为真实可运行的 API 调用，去掉无法直接复制的伪代码。
## [Unreleased]

> 尚未发布的改动合并后写在这里，发布时归入对应版本段落。

### 新增 / 修复 / 变更

- _（暂无待发布条目；上一批通用化改造已归入 1.3.3）_

## [1.1.2] - 2026-11-19

### 新增

- **有状态图引擎 `StateGraph` / `CompiledGraph`**（对标 LangGraph 六能力中的 state-graph + checkpoint + HITL + time-travel + observability）：`addNode` / `addEdge` / `addConditionalEdge` 构图，默认浅合并 reducer 可替换；每一步（含起点/终点）落盘 `Checkpoint`，`parentId` 串成可回溯链；节点内 `ctx.interrupt(payload)` 暂停等待人工输入，`resume(cpId, value)` 注入后重跑该节点；`invoke(input, { fromCheckpoint, stateOverride })` 从历史快照分叉（会按新状态重算后继，不再沿用旧路由）；`observer` 收到完整事件流（start / node_start / node_end / checkpoint / interrupt / resume / end / error），observer 抛错被吞掉不影响图执行；`maxSteps` 防自激循环，节点抛错也落 error checkpoint。checkpointer 可换成任意 `Storage`，已测 MemoryStorage / NodeStorage 跨实例恢复。
- **`Storage.compareAndSwapJSON(key, expected, next)` 原子 CAS 接口**，三个内置适配器全部实现：`MemoryStorage` 用同步读改写、`NodeStorage` 用进程内串行化、`D1Storage` 用条件 `UPDATE ... WHERE key=? AND value=?` + `INSERT OR IGNORE`（跨 Worker 行级原子）。未实现 CAS 的自定义 `Storage` 由护栏侧进程内互斥锁兜底。
- **真实基准脚本 `scripts/benchmark.mjs`**（`npm run bench -- 200`）：跑 dist 真实实现，覆盖 200 步状态图全量 checkpoint、MemoryStorage / NodeStorage 读写、guardExecute 并发占位吞吐。本机实测（node v22.13.1，N=200，连续 4 次采样区间，随负载波动）：状态图 200 步 / 202 checkpoint 用 2.59–3.11 ms（约 6.4–7.7 万 steps/s）；MemoryStorage 写 0.42–0.59 ms / 读 0.15–0.18 ms；NodeStorage 逐条落盘写 46.57–52.48 ms，改 `autosync:false` + 一次 `flush()` 仅 0.59–0.89 ms（约 76–79x）；guardExecute 并发占位 1.35–2.04 ms（约 9.8–14.8 万 ops/s）。

### 修复

- **单日熔断按 UTC 而非本地日期分桶**：原 `todayStr()` 用 `toISOString().slice(0,10)`，导致 UTC+8 用户在每天 08:00（而非午夜）就跳到下一天额度桶，与文档承诺不符。改为用本地年月日分量拼装；回归测试钉 `TZ=Asia/Shanghai` + `2026-10-03T20:00Z`，确认落桶为 `2026-10-04`。
- **并发请求可击穿单日熔断（真 bug）**：原 `checkDailyGate → 执行 → bumpDailyGate` 非原子，10 个并发请求在 cap=3 时全部执行、`gate.count` 只记到 1。改为「先原子占位、再执行、失败退回占位」：`claimGateSlot` 在 `(Storage, key)` 互斥锁 + CAS 重试下完成读-判-加一，只有抢到额度的请求才调用执行器；执行失败 `releaseGateSlot` 退回，保持「只有成功的中/高危才计费」。回归测试：cap=3 / 10 并发 → 恰好执行 3 次、count=3、拦截 7 次；cap=5 / 20 并发同样准确；失败动作 count 回到 0。
- **文档链接与配置**：README / README.en 的 Gitee 镜像链接由旧账号路径 `gitee.com/thousand-code-crafts/*` 更正为 `gitee.com/codecloud-dev/*`；`gitee-mirror.yml` 的仓库路径与 Basic 认证用户名同步改为 `codecloud-dev`（旧 login 作 Gitee push 用户名会被 403 拒绝）；测试横幅与测试数同步为 116。

### 变更

- `tests/run.sh` 增加 `reliability.test.cjs`（23 例）与 `graph.test.cjs`（37 例）。全套 `npm test` 由 56 例增至 **116 例全过**（47 + 9 + 23 + 37）；`npm run build`（含 `tsc` 声明产出）退出码 0；`npx tsc --noEmit` 退出码 0。

## [1.1.1] - 2026-11-14

### 变更

- **升级依赖（仅 devDependencies）**：`@types/node` 20.19.43 → 26.6.6、`esbuild` 0.25.12 → 0.28.2、`typescript` 下限 `^5.4.0` → `^5.9.3`（实际锁定 5.9.3，仍属 5.x 安全线，未跨大版本 7.x）。构建产物与发布包（dist/README/LICENSE）不受影响；`npm run build` 与 `npm test`（56 通过 / 0 失败）均通过，`npm audit` 0 漏洞。
- **文档修正**：README / README.en 的包名由旧前缀 `@mox/agent-core` 统一更正为 `@codecloud-dev/agent-core`，版本徽标与发布状态（已发布）与 `package.json` 实际一致。

## 历史版本

历史变更请看 [Releases 页面](../../releases)；本文件自 2026-11-11 起统一维护，此前条目不再补录，避免与发布记录产生两个互相矛盾的版本来源。

---

**条目写法**：`### 新增` / `### 修复` / `### 变更` / `### 移除` / `### 安全`，每条一句话说清「用户能感知到什么变化」，涉及破坏性变更必须以 **`BREAKING`** 开头标出。
