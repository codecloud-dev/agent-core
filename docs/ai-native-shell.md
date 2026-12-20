# AI 原生终端里的分级自主护栏

> 面向把 agent-core 接入「程序可驱动界面 / AI 终端」的开发者。本文说明一套分级自主护栏如何约束终端里 agent 的行为：哪些操作自动执行、哪些必须确认、哪些永不自动执行，以及审计日志如何落地。
>
> 对应源码：`src/guardrails.ts`、`src/metacognition.ts`、`src/types.ts`。

## 1. 为什么 AI 终端需要「分级自主」而不是「全放 / 全禁」

AI 终端（如 moxsh-terminal）里，agent 一边读终端状态、一边调用工具改动真实世界。两种极端都不可用：

- **全放**：一次越权调用就可能删库、退款、封号，且终端是无人值守的，没人来得及点确认。
- **全禁**：每个只读动作都要人批，agent 退化成「只说不干」的聊天框。

agent-core 的答案是**按风险分级 + 纵深防御**：低危自动、中危受控、高危 fail-closed；再用熔断、影子模式、配额、反思闭环把「自动执行」关进笼子。所有判断平台无关，状态存进注入的 `Storage`，不绑定任何终端实现。

## 2. 三级风险：哪些自动、哪些确认、哪些永不自动

| 级别 | 语义 | 终端里的处理 | 典型工具 |
| ---- | ---- | ------------ | -------- |
| `low`（低危） | 可逆 / 无业务影响 | **自动执行**，不占熔断额度 | `publish_notice`、`memory_save`、`memory_delete`、`memory_search` |
| `mid`（中危） | 有业务影响但可逆 | 需批准或影子模拟，**占额度** | `add_credits`、`grant_membership`、`set_pricing`、`revoke_sessions`、`execute_action` |
| `high`（高危） | 不可逆 / 高影响 | **永不自动执行**，护栏直接拒绝 | `ban_user`、`remove_credits` |

默认分级表 `defaultToolTier` / `defaultRemediationTier` 只是示例，接入方必须按自己业务覆盖。两种扩展方式：

- **按工具名**：`getToolTier(policy, tool)`；
- **按类别（推荐）**：给工具标 `category`（`readonly` / `write` / `destructive` / `network` / `exec`），用 `createCategoryPolicy()` 生成解析器，未知工具走类别默认而非「一律中危」。

关键安全细节：分级取值只认 `low`/`mid`/`high` 白名单，且查**自有属性**——`tool = '__proto__'` / `'constructor'` 这类脏值不会命中原型链绕过分级，统一回退安全默认 `mid`。数值限额（cap / tokens / step）必须是有限数，`NaN` / `Infinity` 一律 fail-closed 抛错，绝不让非法配置悄悄放行护栏。

## 3. 高危的纵深防御：fail-closed，不依赖上层批准门

`guardExecute()` 是「自主 / 无人值守」执行的统一入口。它在最前面就拦高危：

```ts
if (tier === 'high') {
  // 记录 agent_guard_block，返回 { ok:false, blocked:true, reason:'high-tier-blocked' }
  // 绝不触碰 executor / 熔断额度
}
```

即使上层批准门漏拦，高危也到不了执行器。这是**纵深防御**：不把安全寄托在「调用方一定先问人」这一条假设上。

## 4. 中危的两道闸门：单日熔断 + 影子模式

### 4.1 单日自动变更熔断

- 上限默认 `defaultCap = 30`，按**运行地本地日期**归桶（不用 `toISOString().slice(0,10)`，避免 UTC+8 用户在早上 8 点就跨天）。
- 执行前**原子占位**：`claimGateSlot()` 读-判-加一，抢到额度才调用执行器；失败则 `releaseGateSlot()` 退回，保持「只有成功的中/高危才计费」。
- 并发安全两层：进程内按 `(storage, key)` 互斥锁 + `Storage.compareAndSwapJSON`（适配器实现时）跨进程 / 跨 Worker 原子性。这修掉了「并发 10 次全部执行、额度只记 1」的击穿漏洞。
- 只有**中危成功执行**才计费；低危自由自动；高危已在上面拒绝。

### 4.2 影子模式两档

| 档位 | 行为 | 用途 |
| ---- | ---- | ---- |
| `off` | 正常执行 | 生产 |
| `observe`（旧语义，兼容 `'1'`） | 只拦 `mid`，`low` 照常 | 灰度观察中危动作 |
| `dryrun` | 所有非只读动作（`mid`/`high` 及标记 `mutation` 的 `low`）一律只模拟、不碰真实状态 | 对标 Terraform plan：先看「打算做什么」 |

影子模拟返回结构化结果 `{ ok:true, simulated:true, data:{ planned:true } }` 并写审计日志，调用方可以把它渲染成终端里的「预演卡片」给用户复核。

## 5. 多维配额：把「自动」限制在预算内

`checkQuota()` / `commitQuota()` / `recordFailure()` / `resetQuota()` 提供与单日熔断**正交**的可组合闸门，接入方在 `guardExecute()` 前后按需调用：

- `perToolDaily`：每工具每日独立配额；
- `maxStepsPerRun`：单 run 最大步数；
- `maxTokensPerRun` / `maxTokensTotal`：单 run / 累计 token 预算；
- `windowMinutes` / `windowMax`：滑动分钟窗口，补午夜边界突刺；
- `maxConsecutiveFailures` / `failureBackoffMinutes`：连续失败退避熔断。

所有数值同样做 `Number.isFinite` 校验；`checkQuota` 返回命中的闸名（`gate`），便于可观测归因。

## 6. 元认知闭环：先自检，再收尾

护栏之外，`src/metacognition.ts` 提供「思考链 + 执行后自检」协议：

- `buildThink()` 构造四视角推理骨架（`PERSPECTIVES` 可注入替换，不再写死）；
- `buildReflect()` 构造执行后自检，置信度夹紧到 `0..1`；
- `ReflectGate`：变更类动作执行后 `afterMutation()` 置 pending，收到 `reflect` 后 `onReflect()` 清除；准备 `answer` 前若 `isPending` 则驳回重做——**先自检，再收尾**；
- `isMutationTier(tier)` 判断是否需要反思闭环（`low` 不算变更）；
- `normalizeActions()` 兼容模型「单个动作 / 一次吐多个动作数组」，避免「只思考不干事」；
- `CircuitBreaker`：连续失败熔断 + 冷却 + 半开恢复（closed → open → half-open → closed），防止 agent 对反复失败的动作无脑重试。

## 7. 审计与可观测性

- 每次拦截 / 模拟 / 失败都通过注入的 `ActionLogger` 写结构化日志：`agent_guard_block`（含 cap / tier / reason）、`agent_shadow_sim`（含 action / args / shadow）。
- `safeLog()` 包裹日志回调：日志故障不会中断护栏主流程，否则一次日志抖动就会让熔断拦截 / 影子模拟抛错，调用方拿不到结构化结果。
- 配合 `extensions.ts` 的 `TraceRecorder` / `renderTrace` 与 `withRedaction()`，可把整条 `intent → result → terminal` 链路回放出来，且敏感字段脱敏后才落盘。

## 8. 终端接入清单

1. 注入一个实现了 `getJSON` / `setJSON`（建议再加 `compareAndSwapJSON` / `delete` / `listKeys`）的 `Storage`。
2. 用 `createCategoryPolicy()` 给工具标类别，覆盖默认分级表。
3. 所有自主执行统一走 `guardExecute()`；执行前后串接 `checkQuota()` / `commitQuota()` / `recordFailure()`。
4. 变更类动作后接 `ReflectGate`，`answer` 前检查 `isPending`。
5. 灰度期开 `observe` / `dryrun`，观察审计日志再决定是否放开 `off`。
6. 把 `agent_guard_block` / `agent_shadow_sim` 日志接入终端的可观测面板，高危拦截与额度耗尽都要能告警。

> 一句话：低危自动、中危受控、高危永不自动；熔断、影子、配额、反思四道闸叠加，把所有「自动」关进可观测、可回放、可随时叫停的笼子里。
