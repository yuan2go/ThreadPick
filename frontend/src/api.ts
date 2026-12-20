export interface Summary {
  id: string;
  title: string;
  updated: number;
}
export interface Selected extends Summary {
  raw: string;
  gap: boolean;
}
export interface Preview {
  users: number;
  assistants: number;
  other: number;
  skipped: number;
  nodes: number;
  warnings: string[];
  first: string;
  last: string;
}
export interface Reference {
  id: string;
  rows: { mid: string; role: string; text: string }[];
  issues: number;
}
export interface Verification {
  backup: number;
  web: number;
  partial: boolean;
  webWarnings: number;
  backupWarnings: number;
  matchedIds: number;
  consistent: boolean;
  missing: number[];
  extra: number[];
  reordered: number[];
  weak: number[];
  duplicate: number[];
  different: number[];
}
type Server = { nonce: string; maxBytes: number; version: string };
type Results = { preview: Preview; markdown: Blob; reference: Reference };
let server: Server | undefined;

export async function connect() {
  const res = await fetch('/api/v1/status', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw Error('API 未连接');
  const data = await res.json();
  if (!data.nonce || data.name !== 'ThreadPick') throw Error('无效的 API 响应');
  server = data;
  return data as Server;
}
export async function convert<K extends keyof Results>(
  cmd: K,
  record: Selected,
  branches = true,
): Promise<Results[K]> {
  const blob = new Blob([record.raw], { type: 'application/json' });
  for (let retry = 0; retry < 2; retry++) {
    const cfg = server && !retry ? server : await connect();
    if (blob.size > cfg.maxBytes) throw Error('单会话超过 24 MiB。仍可保存单会话 JSON。');
    const res = await fetch('/api/v1/conversations/' + encodeURIComponent(record.id) + '/' + cmd, {
      method: 'POST',
      body: blob,
      signal: AbortSignal.timeout(100000),
      headers: {
        'X-ThreadPick': cfg.nonce,
        'X-Include-Branches': branches ? '1' : '0',
        'X-Archive-Gap': record.gap ? '1' : '0',
      },
    });
    if (res.status === 403 && !retry) continue;
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw Error(data.error || 'API 请求失败，请检查服务连接。');
    }
    return (cmd === 'markdown' ? await res.blob() : await res.json()) as Results[K];
  }
  throw Error('连接已失效，请重试。');
}
export function save(blob: Blob, name: string) {
  const a = document.createElement('a'),
    url = URL.createObjectURL(blob);
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
export const jsonFile = (value: unknown) =>
  new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
export function message(err: unknown) {
  return err instanceof Error && !(err instanceof TypeError)
    ? err.message
    : '暂时无法连接 API，请重试。';
}
