import { useRef, useState, useEffect, type FormEvent } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  Bookmark,
  ChevronRight,
  Download,
  ExternalLink,
  FileCheck2,
  Link2,
  LockKeyhole,
  Puzzle,
  ScanLine,
  X,
} from 'lucide-react';
import { targetOf } from '../logic.js';
import artwork from './export.svg';
const downloadPath = '/threadpick-extension.zip';
export function Live() {
  const [value, setValue] = useState('');
  const [error, setError] = useState(false);
  function open(e: FormEvent) {
    e.preventDefault();
    const t = targetOf(value);
    if (!t) {
      setError(true);
      return;
    }
    window.open(t.url, '_blank', 'noopener,noreferrer');
  }
  const steps = [
    [Puzzle, '安装扩展', '在 Chrome 或 Edge 中加载解压后的扩展文件夹。'],
    [ScanLine, '选择导出方式', '点击拾谈图标导出 Markdown 或离线网页，或按 Alt + Shift + U 验收 ChatGPT 会话。'],
    [FileCheck2, '打开离线网页', '双击 HTML 阅读。扫描面板生成的网页可另存 Markdown。验收 ZIP 另含核对报告。'],
  ] as const;
  return (
    <>
      <section className="hero card">
        <form onSubmit={open}>
          <label htmlFor="target">会话链接或 ID</label>
          <div className={'field ' + (error ? 'bad' : '')}>
            <Link2 size={19} />
            <input
              id="target"
              placeholder="https://chatgpt.com/c/…"
              autoComplete="off"
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                setError(false);
              }}
            />
            {value && (
              <button
                type="button"
                aria-label="清空链接"
                onClick={() => {
                  setValue('');
                  setError(false);
                }}
              >
                <X size={16} />
              </button>
            )}
          </div>
          {error && (
            <p role="alert" className="warn">
              请输入有效的 ChatGPT 会话链接或 ID。
            </p>
          )}
          <div className="actions">
            <button className="primary" type="submit">
              打开会话 <ArrowUpRight size={17} />
            </button>
            <a className="secondary" href={downloadPath} download>
              <Download size={16} />
              下载扩展
            </a>
          </div>
          <p className="hint">
            首次使用？
            <a href="#extension">
              查看扩展安装步骤 <ChevronRight size={14} />
            </a>
          </p>
        </form>
        <img className="art" src={artwork} alt="" />
      </section>
      <div className="section-title">
        <h2>导出流程</h2>
        <a href="#guide">
          使用指南 <ArrowRight size={15} />
        </a>
      </div>
      <div className="steps">
        {steps.map(([Icon, title, body], i) => (
          <article key={title}>
            <div className="step-head">
              <span className="icon">
                <Icon size={21} />
              </span>
              <span>0{i + 1}</span>
            </div>
            <h3>{title}</h3>
            <p>{body}</p>
          </article>
        ))}
      </div>
      <p className="privacy">
        <LockKeyhole size={15} /> 网页扫描在当前标签页内完成，聊天正文不会发送到 ThreadPick 服务。
      </p>
    </>
  );
}

export function Extension() {
  const bookmark = useRef<HTMLAnchorElement>(null);
  const [tip, setTip] = useState('把书签拖入浏览器书签栏，在已打开的会话页点击它。');
  useEffect(() => {
    fetch('/bookmark.js')
      .then((r) => {
        if (!r.ok) throw Error();
        return r.text();
      })
      .then((t) => {
        bookmark.current?.setAttribute('href', 'javascript:' + encodeURIComponent(t));
      })
      .catch(() => setTip('书签加载失败。请尝试下载扩展。'));
  }, []);
  return (
    <div className="columns">
      <section className="card box">
        <h2>安装扩展</h2>
        <p>支持桌面版 Chrome 和 Edge。下载后解压，保留整个文件夹。</p>
        <a className="primary" download href={downloadPath}>
          <Download />
          下载扩展 ZIP
        </a>
        <ol>
          <li>
            进入 <code>chrome://extensions</code> 或 <code>edge://extensions</code>。
          </li>
          <li>开启开发者模式，点击「加载已解压的扩展程序」，选择包含 manifest.json 的文件夹。</li>
          <li>
            固定拾谈图标，在 ChatGPT 或 Gemini 会话页点击图标，或按 <kbd>Alt + Shift + Y</kbd>。Mac 使用 Option 键。
          </li>
        </ol>
      </section>
      <section className="card box">
        <h2>一键追溯上游</h2>
        <p>
          在 chatgpt.com 的目标会话按 <kbd>Alt + Shift + L</kbd>，首次按提示授予网站权限。扩展逐层读取同源会话数据，用临时标签页核对网页，打包为含离线网页、Markdown、附件和报告的 ZIP。
        </p>
        <h3>一键验收 ChatGPT 长会话</h3>
        <p>
          按 <kbd>Alt + Shift + U</kbd> 或点击 ChatGPT 扫描面板里的「一键验收」。扩展先完整扫描，再在第二次扫描中途保存并读回断点，核对差异后补扫。解压 ZIP 打开 HTML 阅读，另含 Markdown 和 JSON 报告。
        </p>
        <p>
          临时断点含明文，完成后自动删除。写入后中断可在同一会话继续或清除。两遍都没加载的消息仍可能漏读。在扩展面板点击「从备份恢复」，可按会话 ID 从本机备份提取。
        </p>
        <h3>恢复普通扫描</h3>
        <p>
          在原会话页点击扩展，打开 ChatGPT 扫描面板，选择「导入断点」。程序会核对已保存的普通扫描前缀，重新反向慢扫。若分支有变化，会丢弃旧记录并重扫。
        </p>
        <p>可在扩展选项页检查断点，或选择网页 Markdown 离线生成交接文档。</p>
        <h3>书签方式</h3>
        <p>{tip}</p>
        <a
          className="secondary"
          draggable
          ref={bookmark}
          onClick={(e) => {
            e.preventDefault();
            setTip('请拖动下方按钮到书签栏，在 ChatGPT 页面使用。');
          }}
        >
          <Bookmark />
          拾谈 · 导出会话
        </a>
      </section>
    </div>
  );
}
const faq = [
  [
    '怎样接续已达到长度上限的聊天？',
    '在「会话接力」中选择扩展或书签导出的原始网页 Markdown，也可以在备份预览中点击「生成交接文档」。规则按发言人和消息顺序提取，可能漏掉隐含要求或保留旧决定。请核对原文、删去敏感信息，再把编辑后的交接稿复制到新聊天。仅凭链接无法读取会话。',
  ],
  [
    '怎样导出打开的超长会话？',
    '在 ChatGPT 或 Gemini 会话页等回复结束，点击扩展并选择导出格式。保持弹窗打开。ChatGPT 优先用当前登录会话读取同源接口的当前分支，降级时只读页面已加载内容。Gemini 会自动滚动加载历史。请核对首尾和警告，附件只保留说明或名称。',
  ],
  [
    '怎样避免中断丢失进度？',
    '「暂停」保留当前页面进度。「保存断点」会下载含明文的 .threadpick.json。请在关页或刷新前手动保存。重新打开同一会话后即可导入。停止或异常时可保存标记为未完成的部分稿，诊断文件只含计数和状态。',
  ],
  [
    '如何判断是否漏掉了消息？',
    '两轮网页扫描仍可能同时漏掉内容。在完整性校验页选取同一时间的官方备份和网页导出的原始 Markdown。只有主线的消息 ID、顺序、作者及正文全部一致且无警告，才会报告一致。公式、代码格式和备份时间差异也可能引起警告。',
  ],
  [
    '如何使用备份？',
    '选择官方 ZIP、单会话 JSON 或同一批次的所有 JSON 分卷。留空链接可按标题查找，注意区分同名会话。主线按 current_node 回溯。无法确定主线时可另存 JSON。单会话上限为 24 MiB。',
  ],
  [
    '数据在哪里处理？',
    '网页扫描和断点读取在浏览器中完成。备份在浏览器中筛选，选中的会话会发送到当前 Web 应用所连接的 API。服务不保存聊天记录。请仅使用可信部署。核对用的网页 Markdown 留在浏览器内。',
  ],
];
export function Guide() {
  return (
    <section className="card box faq">
      {faq.map(([q, a], i) => (
        <details key={q} open={i === 0}>
          <summary>{q}</summary>
          <p>{a}</p>
        </details>
      ))}
      <a
        className="link"
        href="https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data"
        target="_blank"
        rel="noreferrer"
      >
        获取官方备份 <ExternalLink />
      </a>
    </section>
  );
}
