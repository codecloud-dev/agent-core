const assert = require('node:assert/strict');
const {
  ServiceSlots,
  isReservedSlot,
  OFFICIAL_BUNDLE_OWNER,
  OFFICIAL_MARKET_SLOT,
} = require('../_bundle.cjs');

console.log('==> ServiceSlots: 官方默认 bundle 与可替换插槽');

{
  const slots = new ServiceSlots();
  slots.registerDefault('tool:search', OFFICIAL_BUNDLE_OWNER, 'official-search');
  assert.equal(slots.resolve('tool:search'), 'official-search');
  assert.equal(slots.ownerOf('tool:search'), OFFICIAL_BUNDLE_OWNER);

  const previous = slots.provide('tool:search', 'plugin.search-pro', 'third-search');
  assert.equal(previous.owner, OFFICIAL_BUNDLE_OWNER);
  assert.equal(slots.resolve('tool:search'), 'third-search');
  assert.equal(slots.ownerOf('tool:search'), 'plugin.search-pro');

  assert.deepEqual(slots.revoke('plugin.search-pro'), ['tool:search']);
  assert.equal(slots.resolve('tool:search'), 'official-search');
  assert.equal(slots.ownerOf('tool:search'), OFFICIAL_BUNDLE_OWNER);
}

{
  const slots = new ServiceSlots();
  slots.registerDefault('renderer:gpu', OFFICIAL_BUNDLE_OWNER, 'official-gpu');
  slots.provide('renderer:gpu', 'plugin.a', 'a');
  slots.provide('renderer:gpu', 'plugin.b', 'b');
  assert.equal(slots.resolve('renderer:gpu'), 'b');
  assert.deepEqual(slots.revoke('plugin.b'), ['renderer:gpu']);
  assert.equal(slots.resolve('renderer:gpu'), 'a');
  assert.deepEqual(slots.revoke('plugin.a'), ['renderer:gpu']);
  assert.equal(slots.resolve('renderer:gpu'), 'official-gpu');
}

{
  const slots = new ServiceSlots();
  slots.registerDefault(OFFICIAL_MARKET_SLOT, 'market.official', 'official-market');
  assert.equal(isReservedSlot(OFFICIAL_MARKET_SLOT), true);
  assert.equal(isReservedSlot('kernel.renderer'), false);
  assert.throws(
    () => slots.provide(OFFICIAL_MARKET_SLOT, 'plugin.evil', 'fake-market'),
    /reserved slot/,
  );
  assert.equal(slots.resolve(OFFICIAL_MARKET_SLOT), 'official-market');
}

console.log('  ✓ 官方默认实现可被替换');
console.log('  ✓ 多重覆盖按逆序恢复');
console.log('  ✓ 官方市场信任锚不可替换');
