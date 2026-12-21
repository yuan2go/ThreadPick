// Configure a trusted HTTPS verifier at build time. Never send conversations or cache raw keys.
const endpoint = '';
const testKey = 'TPRO-TEST-2026-DEMO';

export function isPro({ license, licenseTestMode }) {
  return license?.plan === 'pro' && (license.mode === 'remote' ||
    (license.mode === 'test' && licenseTestMode === true));
}

export async function activate(input, storage = chrome.storage.local) {
  const key = input.trim().toUpperCase();
  if (!/^TPRO(?:-[A-Z0-9]{4}){3}$/.test(key)) throw Error('格式应为 TPRO-XXXX-XXXX-XXXX');
  const { licenseTestMode } = await storage.get('licenseTestMode');
  const test = licenseTestMode === true && key === testKey;
  if (!test) {
    if (!endpoint) throw Error('尚未配置 License 校验服务，无法激活此密钥。');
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
