import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import ConfigProvider from 'antd/es/config-provider';
import {
  Archive,
  BookCopy,
  ArrowUpRight,
  BookOpen,
  ChevronRight,
  Github,
  Menu,
  Monitor,
  PanelTop,
  PlayCircle,
  Puzzle,
  ShieldCheck,
} from 'lucide-react';
import { connect } from './api';
import { useArchive } from './useArchive';
import { Handoff, useHandoff } from './Handoff';
import { Backup } from './Backup';
import { Live, Extension, Guide } from './Pages';
import mark from '../logo.svg';
import '../styles.css';

const routes = {
  live: {
    name: '网页导出',
    icon: PanelTop,
    title: '导出 ChatGPT 会话',
    detail: '在已登录的浏览器中打开会话，用扩展将当前分支保存为 Markdown。',
  },
  backup: {
    name: '备份导出',
    icon: Archive,
    title: '从备份导出',
    detail: '在浏览器中检索备份，只将选中的会话发送给当前部署的 Rust 服务。',
  },
  handoff: {
    name: '会话接力',
    icon: BookCopy,
    title: '会话接力',
    detail: '从历史会话提取最新进展，核对后复制到新聊天，或下载交接文档。',
  },
  verify: {
    name: '完整性校验',
    icon: ShieldCheck,
    title: '核对导出完整性',
    detail: '用相同时间、相同分支的备份，对照网页导出的消息、作者、顺序和正文。',
  },
  extension: {
    name: '浏览器扩展',
    icon: Puzzle,
    title: '浏览器扩展',
    detail: '在 ChatGPT 或 Gemini 会话页导出 Markdown、离线网页或复制正文。扩展独立运行，无需部署后台服务。',
  },
  guide: {
    name: '使用指南',
    icon: BookOpen,
    title: '使用指南',
    detail: '了解导出的范围、失败恢复方式和数据处理边界。',
  },
};
type Route = keyof typeof routes;
function current(): Route {
  const hash = location.hash.slice(1);
  return Object.hasOwn(routes, hash) ? (hash as Route) : 'live';
}
function App() {
  const [page, setPage] = useState(current),
    [menu, setMenu] = useState(false);
  const [status, setStatus] = useState('连接中');
  const a = useArchive();
  const relay = useHandoff();
  const check = () =>
    connect()
      .then(() => setStatus('服务已连接'))
      .catch(() => setStatus('未连接 · 重试'));
  useEffect(() => {
    const navigate = () => {
      setPage(current());
      setMenu(false);
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', navigate);
    check();
    const timer = setInterval(check, 60000);
    return () => {
      window.removeEventListener('hashchange', navigate);
      clearInterval(timer);
    };
  }, []);
  const nav = (key: Route) => {
    const item = routes[key],
      Icon = item.icon;
    return (
      <a
        href={'#' + key}
        key={key}
        aria-current={page === key ? 'page' : undefined}
        onClick={() => setMenu(false)}
      >
        <Icon size={18} />
        {item.name}
      </a>
    );
  };
  return (
    <div
      className="layout"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => e.preventDefault()}
    >
      {menu && <button aria-label="关闭导航" className="scrim" onClick={() => setMenu(false)} />}
      <aside className={menu ? 'show' : ''}>
        <a className="brand" href="#live">
          <img src={mark} alt="" />
          ThreadPick
        </a>
        <nav>
          <h4>工作区</h4>
          {nav('live')}
          {nav('backup')}
          {nav('handoff')}
          {nav('verify')}
          <h4>工具与帮助</h4>
          {nav('extension')}
          {nav('guide')}
        </nav>
        <div className="version">
          <Monitor size={16} />
          ThreadPick <span>v0.7.0</span>
        </div>
      </aside>
      <main>
        <header>
          <div className="crumb">
            <button aria-label="展开导航" onClick={() => setMenu(true)}>
              <Menu />
            </button>
            <span>拾谈</span>
            <ChevronRight size={15} />
            {routes[page].name}
          </div>
          <div className="utilities">
            <button className="connection" onClick={check}>
              <i className={status === '服务已连接' ? 'online' : ''} />
              {status}
            </button>
            <a href="https://github.com/yuan2go/ThreadPick" target="_blank" rel="noreferrer">
              <Github size={18} />
              GitHub
              <ArrowUpRight size={14} />
            </a>
          </div>
        </header>
        <div className="content">
          <div className="heading">
            <div>
              <h1>{routes[page].title}</h1>
              <p>{routes[page].detail}</p>
            </div>
            {page === 'live' && (
              <button
                className="example"
                disabled={!!a.busy}
                onClick={() => {
                  location.hash = 'backup';
                  a.demo();
                }}
              >
                <PlayCircle size={17} />
                试用示例
              </button>
            )}
          </div>
          {page === 'live' ? (
            <Live />
          ) : page === 'handoff' ? (
            <Handoff state={relay} record={a.result?.meta ? a.result.record : undefined} />
          ) : page === 'extension' ? (
            <Extension />
          ) : page === 'guide' ? (
            <Guide />
          ) : (
            <Backup
              a={a}
              verify={page === 'verify'}
              onHandoff={(record) => {
                location.hash = 'handoff';
                relay.start(record);
              }}
            />
          )}
        </div>
      </main>
    </div>
  );
}
createRoot(document.getElementById('root')!).render(
  <ConfigProvider theme={{ token: { colorPrimary: '#10755b', fontFamily: 'inherit' } }}>
    <App />
  </ConfigProvider>,
);
