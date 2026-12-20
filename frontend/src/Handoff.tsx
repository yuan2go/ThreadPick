import { useEffect, useRef, useState } from 'react';
import {
  Archive,
  Check,
  Clipboard,
  Download,
  FileText,
  LockKeyhole,
  UploadCloud,
} from 'lucide-react';
import { convert, message, save, type Selected } from './api';
import type { makeHandoff } from '../../extension/handoff.js';

type Draft = ReturnType<typeof makeHandoff>;
type WorkerReply = { result?: Draft; error?: string };
export function useHandoff() {
  const [draft, setDraft] = useState<Draft>();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const worker = useRef<Worker | null>(null);
  const generation = useRef(0);
  const stop = () => {
    generation.current++;
    worker.current?.terminate();
    worker.current = null;
  };
  useEffect(() => stop, []);
  const clear = () => {
    stop();
    setBusy(false);
    setError('');
    setText('');
    setDraft(undefined);
  };
  async function start(input: File | Selected) {
    clear();
    setBusy(true);
    const rev = generation.current;
    const finish = ({ result, error }: WorkerReply) => {
      if (rev !== generation.current) return;
      stop();
      setBusy(false);
      if (!result) setError(error || '无法生成交接文档。');
      else {
        setDraft(result);
        setText(result.markdown);
      }
    };
    try {
      const data =
        input instanceof File
          ? { file: input }
          : { reference: await convert('reference', input), title: input.title, id: input.id };
      if (rev !== generation.current) return;
      const task = new Worker(new URL('../../extension/handoff-worker.js', import.meta.url), {
        type: 'module',
      });
      worker.current = task;
      task.onmessage = (event: MessageEvent<WorkerReply>) => finish(event.data);
      task.onerror = () => finish({ error: '提取中断，请检查文件并重试。' });
      task.postMessage(data);
    } catch (e) {
      finish({ error: message(e) });
    }
  }
  return { draft, text, setText, start, busy, error, clear };
}

export function Handoff({
  state,
  record,
}: {
  state: ReturnType<typeof useHandoff>;
  record?: Selected;
}) {
  const { draft, text, setText, busy, error, clear, start } = state;
  const input = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [drag, setDrag] = useState(false);
  const [notice, setNotice] = useState('');
  useEffect(() => setNotice(''), [draft, text]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setNotice('已复制，粘贴到新聊天即可继续。');
    } catch {
      editor.current?.select();
      setNotice('浏览器无法自动复制，请按 Ctrl+C 或 ⌘C。');
    }
  }
  return (
    <div className="columns relay">
      <section className="card box">
        <div className="line">
          <h2>选择会话</h2>
          {(busy || draft || error) && (
            <button className="link" onClick={clear}>
              {busy ? '取消' : '清空交接稿'}
            </button>
          )}
        </div>
        <input
          hidden
          type="file"
          id="handoff-file"
          accept=".md,.markdown"
          ref={input}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) start(file);
            e.target.value = '';
          }}
        />
        <button
          className={'drop ' + (drag ? 'hover' : '')}
          disabled={busy}
          onClick={() => input.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            if (!busy) setDrag(true);
          }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDrag(false);
            const file = e.dataTransfer.files[0];
            if (!busy && file) start(file);
          }}
        >
          <UploadCloud size={27} />
          <strong>选择或拖入网页 Markdown</strong>
          <span>扩展或书签导出的原始 .md · 最大 64 MiB</span>
        </button>
        <h3>从备份提取</h3>
        {record && (
          <p>
            {record.title || '未命名会话'}
            <br />
            <small>{record.id}</small>
          </p>
        )}
        <p>仅将选中的单会话发送到当前部署的 API 来读取主线，忽略其他分支。</p>
        <div className="actions">
          {record && (
            <button className="secondary" disabled={busy} onClick={() => start(record)}>
              <Archive />
              使用所选备份
            </button>
          )}
          <a href="#backup" className="link">
            {record ? '更换备份' : '前往备份导出选择会话'}
          </a>
        </div>
        <p className="privacy">
          <LockKeyhole size={16} />
          网页文件和提取结果留在浏览器，不调用外部模型。
        </p>
        {busy && <p role="status">正在读取当前分支并整理交接内容…</p>}
        {error && (
          <p className="warn" role="alert">
            {error}
          </p>
        )}
      </section>
      <section className="card box">
        <div className="line">
          <h2>上下文交接文档</h2>
          {draft && <small>{text.length} 字符</small>}
        </div>
        {!draft ? (
          <div className="placeholder">
            <FileText size={35} />
            <h3>选择来源后自动生成</h3>
            <p>按需求、决策、进度和未完成的任务整理，保留发言人和原消息序号。</p>
          </div>
        ) : (
          <>
            <small>会话 {draft.id}</small>
            <div className="metrics">
              {draft.counts.map(({ label, count }, i) => (
                <div key={label} title={label}>
                  <b>{count}</b>
                  {['需求', '决策', '进度', '待办'][i]}
                </div>
              ))}
            </div>
            {draft.warnings.length > 0 && (
              <p className="warn" role="status">
                {draft.warnings.join(' ')}
              </p>
            )}
            <label htmlFor="handoff-text">核对并编辑 Markdown</label>
            <textarea
              id="handoff-text"
              ref={editor}
              spellCheck={false}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <p className="fine">
              本地规则可能漏判，请复查变更、待办和隐私。切换来源或刷新会清除编辑。
            </p>
            <div className="actions">
              <button className="primary" disabled={!text.trim()} onClick={copy}>
                {notice.startsWith('已复制') ? <Check /> : <Clipboard />}复制交接稿
              </button>
              <button
                className="secondary"
                disabled={!text.trim()}
                onClick={() =>
                  save(
                    new Blob([text], { type: 'text/markdown;charset=utf-8' }),
                    'ThreadPick-' + draft.id.slice(0, 12) + '-HANDOFF.md',
                  )
                }
              >
                <Download />
                下载交接文档
              </button>
            </div>
            <p role="status">{notice}</p>
          </>
        )}
      </section>
    </div>
  );
}
