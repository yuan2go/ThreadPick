import test from 'node:test';
import assert from 'node:assert/strict';
import { ENTITLEMENT_CONFIG as config, getEntitlementState, canUse, isProFeature,
  shouldShowUpgradePrompt, showProBadge, readEntitlements } from '../extension/entitlements.js';
import { activate } from '../extension/license.js';

const free = ['export_markdown', 'export_html', 'copy_markdown', 'include_thinking', 'assistant_filter'];
const pro = ['branch_select', 'branch_all_export', 'upstream_trace', 'range_filter', 'batch_export',
  'export_pdf', 'export_obsidian', 'export_zip', 'export_notes'];

test('open by default without a license, storage lookup or network verification', async t => {
  assert.equal(config.unlockAll, true);
  assert.equal(config.licenseEndpoint, '');
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('no network'); });
  const storage = { get: () => assert.fail('no storage lookup'), set: () => assert.fail('no activation') };
  const state = getEntitlementState();
  assert.deepEqual(state, { unlockAll: true, plan: 'pro', licenseActive: false });
  assert.deepEqual(await readEntitlements(storage), state);
  assert.deepEqual(Object.keys(config.features).sort(), [...free, ...pro].sort());
  for (const key of Object.keys(config.features)) {
    assert.equal(canUse(key), true, key);
    assert.equal(shouldShowUpgradePrompt(key), false, key);
    assert.equal(showProBadge(key), false, key);
  }
  const saved = config.licenseEndpoint;
  t.after(() => { config.licenseEndpoint = saved; });
  config.licenseEndpoint = 'https://example.invalid/verify';
  await assert.rejects(activate('TPRO-TEST-2026-DEMO', storage), /无需激活/);
  assert.equal(fetch.mock.callCount(), 0);
});

for (const plan of ['free','pro']) {
  test('restricted build enforces the full feature table for ' + plan, () => {
    const state = getEntitlementState({ unlockAll: false, plan });
    assert.equal(state.plan, plan);
    for (const key of [...free, ...pro]) {
      const allowed = plan === 'pro' || free.includes(key);
      assert.equal(isProFeature(key), pro.includes(key), key);
      assert.equal(canUse(key, state), allowed, key);
      assert.equal(shouldShowUpgradePrompt(key, state), !allowed, key);
      assert.equal(showProBadge(key, state), pro.includes(key), key);
    }
  });
}

test('only build policy and an active license grant access, ignoring stored overrides', async t => {
  const saved = { ...config };
  t.after(() => Object.assign(config, saved));
  config.showProBadgesWhenUnlocked = true;
  assert.equal(showProBadge('branch_select'), true);
  assert.equal(showProBadge('export_html'), false);
  config.unlockAll = false;
  const data = { unlockAll: true, plan: 'pro', license: { mode: 'test', plan: 'pro' } };
  const storage = { get: async () => data };
  assert.equal((await readEntitlements(storage)).plan, 'free');
  data.licenseTestMode = true;
  assert.equal((await readEntitlements(storage)).licenseActive, true);
  data.licenseTestMode = false;
  data.license.mode = 'remote';
  assert.deepEqual(await readEntitlements(storage), { unlockAll: false, plan: 'pro', licenseActive: true });
  config.features = { ...config.features, upstream_trace: 'free' };
  assert.equal(canUse('upstream_trace'), true);
  assert.equal(canUse('branch_select'), false);
});
