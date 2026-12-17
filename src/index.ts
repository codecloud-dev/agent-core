// @mox/agent-core · 公共出口
export * from './types';
export * from './metacognition';
export * from './guardrails';
export * from './graph';
export * from './telemetry';
export * from './extensions';
export * from './plugin-slots';
export * from './durable-run';
// 适配器（平台相关，按需引入；核心逻辑本身不依赖任何平台）
export { D1Storage, type D1Like, type D1StorageOptions } from './adapters/cloudflare';
export { MemoryStorage } from './adapters/memory';
export { NodeStorage, type NodeStorageOptions } from './adapters/node';
