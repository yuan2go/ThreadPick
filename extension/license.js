// Configure a trusted HTTPS verifier at build time. Never send conversations or cache raw keys.
import { ENTITLEMENT_CONFIG, getEntitlementState } from './entitlements.js';
const testKey = 'TPRO-TEST-2026-DEMO';

export function isPro({ license, licenseTestMode }) {
  return getEntitlementState({ license, licenseTestMode }).licenseActive;
}

export async function activate(input, storage = chrome.storage.local) {
  const { unlockAll, licenseEndpoint: endpoint } = ENTITLEMENT_CONFIG;
  if (unlockAll) throw Error('当前版本已开放全部功能，无需激活。');
  const key = input.trim().toUpperCase();
  if (!/^TPRO(?:-[A-Z0-9]{4}){3}$/.test(key)) throw Error('格式应为 TPRO-XXXX-XXXX-XXXX');
  const { licenseTestMode } = await storage.get('licenseTestMode');
  const test = licenseTestMode === true && key === testKey;
  if (!test) {
    if (!endpoint || !/^https:\/\//i.test(endpoint)) throw Error('尚未配置 HTTPS License 校验服务，无法激活此密钥。');
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(10000),
      body: JSON.stringify({ key }),
    });
    if (!response.ok || (await response.json()).valid !== true) throw Error('License 校验失败。');
  }
  const license = { plan: 'pro', mode: test ? 'test' : 'remote', suffix: key.slice(-4) };
  await storage.set({ license });
  return license;
}
