import { useState, useEffect, useRef } from 'react';
import Checkbox from 'antd/es/checkbox';
import Progress from 'antd/es/progress';
import {
  ArrowDownToLine,
  BookCopy,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Download,
  FileCheck2,
  FileJson,
  FileText,
  FolderOpen,
  Link2,
  PlayCircle,
  Search,
  UploadCloud,
  X,
} from 'lucide-react';
import { basename } from '../logic.js';
import { jsonFile, save, type Selected, type Verification } from './api';
import type { useArchive } from './useArchive';
type ArchiveState = ReturnType<typeof useArchive>;
function Report({ data: r }: { data: Verification }) {
  const labels = {
    missing: '未匹配',
    different: '作者或正文不同',
    reordered: '顺序有变',
    weak: '仅按正文匹配',
    extra: '网页多出',
    duplicate: '网页重复标识',
  };
  return (
    <section className="report" role="status">
      <h3>
        {r.consistent ? <CircleCheck /> : <CircleAlert />}
        {r.consistent ? '与备份当前分支一致' : '仍需核对'}
      </h3>
      <p>
        备份 {r.backup} 条，网页 {r.web} 条，匹配消息 ID {r.matchedIds} 条。
      </p>
      {r.partial && <p className="warn">这是未完成的部分稿。</p>}
      {r.webWarnings + r.backupWarnings > 0 && (
        <p>
          网页警告 {r.webWarnings} 项，备份警告 {r.backupWarnings} 项。
        </p>
      )}
      {(Object.keys(labels) as (keyof typeof labels)[]).map(
        (k) =>
          r[k].length > 0 && (
            <p key={k}>
              {labels[k]} {r[k].length} 条（{k === 'extra' || k === 'duplicate' ? '网页' : '备份'}
              序号 {r[k].slice(0, 12).join('、')}
              {r[k].length > 12 ? '…' : ''}）
            </p>
          ),
      )}
      <button className="secondary" onClick={() => save(jsonFile(r), 'ThreadPick-report.json')}>
        <Download />
        保存核对报告
      </button>
    </section>
  );
}
export function Backup({
  a,
  verify,
  onHandoff,
}: {
  a: ArchiveState;
  verify: boolean;
  onHandoff: (record: Selected) => void;
}) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(40);
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null),
    md = useRef<HTMLInputElement>(null);
  const { record, meta } = a.result || {};
  const filtered = a.items.filter((v) =>
    (v.id + ' ' + v.title).toLowerCase().includes(search.trim().toLowerCase()),
  );
  const busy = !!a.busy;
  useEffect(() => {
    setSearch('');
    setPage(40);
  }, [a.items]);
  return (
    <div className="columns">
      <section className="card box">
        <div className="line">
          <h2>选择备份</h2>
          <button className="link" disabled={busy} onClick={a.clear}>
            清空
          </button>
        </div>
        <input
          hidden
          type="file"
          id="files"
          multiple
          ref={input}
          accept=".zip,.json,.jsonl"
          onChange={(e) => {
            a.choose(Array.from(e.target.files || []));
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
            if (!busy) a.choose(Array.from(e.dataTransfer.files));
          }}
        >
          <UploadCloud size={27} />
          <strong>
            {a.files.length === 0
              ? '选择文件或拖到这里'
              : a.files.length === 1
                ? a.files[0].name
                : '已选 ' + a.files.length + ' 个文件'}
          </strong>
          <span>ZIP / JSON / JSONL · 支持多分卷</span>
        </button>
        <label htmlFor="filter">
          会话链接或 ID <small>可选</small>
        </label>
        <div className="field">
          <Link2 />
          <input
            id="filter"
            disabled={busy}
            value={a.query}
            placeholder="留空后按标题查找"
            onChange={(e) => a.changeQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') a.scan();
            }}
          />
          {a.query && (
            <button aria-label="清空筛选" disabled={busy} onClick={() => a.changeQuery('')}>
              <X />
            </button>
          )}
        </div>
        <div className="actions">
          <button className="primary" disabled={busy} onClick={a.scan}>
            <FolderOpen />
            读取备份
          </button>
          {busy && (
            <button className="secondary" onClick={a.cancel}>
              取消
            </button>
          )}
        </div>
        {a.progress !== undefined && (
          <Progress percent={Math.round(a.progress * 100)} size="small" />
        )}
        {a.busy && <p role="status">{a.busy}</p>}
        {a.error && (
          <p className="warn" role="alert">
            {a.error}
          </p>
        )}
        {a.items.length > 0 && (
          <>
            <div className="field">
              <Search />
              <input
                aria-label="按标题或 ID 搜索"
                placeholder="搜索标题或 ID"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(40);
                }}
              />
            </div>
            <p>找到 {filtered.length} 条会话</p>
            <div className="choices">
              {filtered.slice(0, page).map((v) => (
                <button key={v.id} disabled={busy} onClick={() => a.pick(v.id)}>
                  {v.title || '未命名会话'}
                  <small>{v.id}</small>
                </button>
              ))}
              {filtered.length > page && (
                <button onClick={() => setPage(page + 40)}>显示更多</button>
              )}
            </div>
          </>
        )}
      </section>
      <section className="card box result">
        <h2>{verify ? '校验网页文件' : '会话预览'}</h2>
        {!record ? (
          <div className="placeholder">
            {verify ? <FileCheck2 size={35} /> : <FileText size={35} />}
            <h3>{verify ? '先定位备份中的会话' : '等待选择会话'}</h3>
            <p>
              {verify
                ? '然后选取扩展导出的原始 .md 文件。支持 v0.2 起的网页索引。'
                : '读取备份后，可核对消息数量、首尾内容和其他分支。'}
            </p>
            <button className="link" disabled={busy} onClick={a.demo}>
              <PlayCircle />
              试用示例会话
            </button>
          </div>
        ) : (
          <>
            <h3>{record.title || '未命名会话'}</h3>
            <small>{record.id}</small>
            {meta && (
              <>
                <div className="metrics">
                  {[
                    [meta.users, '提问'],
                    [meta.assistants, '回复'],
                    [meta.other, '其他分支消息'],
                  ].map(([n, l]) => (
                    <div key={l}>
                      <b>{n}</b>
                      {l}
                    </div>
                  ))}
                </div>
                <small>首条消息</small>
                <p>{meta.first}</p>
                <small>末条消息</small>
                <p>{meta.last}</p>
                {meta.warnings.map((v) => (
                  <p className="warn" key={v}>
                    {v}
                  </p>
                ))}
                {verify ? (
                  <>
                    <input
                      type="file"
                      id="markdown"
                      ref={md}
                      hidden
                      accept=".md,.markdown"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) a.generate(file);
                        e.target.value = '';
                      }}
                    />
                    <button className="primary" disabled={busy} onClick={() => md.current?.click()}>
                      <FileCheck2 />
                      选择网页 Markdown
                    </button>
                    {a.report && <Report data={a.report} />}
                  </>
                ) : (
                  <>
                    {meta.other > 0 && (
                      <Checkbox
                        checked={a.branches}
                        disabled={busy}
                        onChange={(e) => a.setBranches(e.target.checked)}
                      >
                        将其他分支写入附录
                      </Checkbox>
                    )}
                    <div className="actions">
                      <button className="primary" disabled={busy} onClick={() => a.generate()}>
                        <ArrowDownToLine />
                        下载 Markdown
                      </button>
                      <button
                        className="secondary"
                        disabled={busy}
                        onClick={() => onHandoff(record)}
                      >
                        <BookCopy />
                        生成交接文档
                      </button>
                      <a href="#verify" className="link">
                        核对网页文件
                        <ChevronRight />
                      </a>
                    </div>
                  </>
                )}
              </>
            )}
            <button
              className="link raw"
              onClick={() =>
                save(
                  new Blob([record.raw], { type: 'application/json' }),
                  basename(record.title, record.id) + '.json',
                )
              }
            >
              <FileJson />
              保存单会话 JSON
            </button>
            <p className="fine">原始 JSON 含会话及元数据，请妥善保管。</p>
          </>
        )}
      </section>
    </div>
  );
}
