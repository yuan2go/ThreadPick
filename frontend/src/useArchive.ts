import { useEffect, useRef, useState } from 'react';
import { basename, targetOf, verifyExport } from '../logic.js';
import sample from '../sample.json';
import {
  convert,
  save,
  message,
  type Preview,
  type Selected,
  type Summary,
  type Verification,
} from './api';

type Output = { record: Selected; meta?: Preview };
type ArchiveEvent = {
  progress?: number;
  error?: string;
  result?: { selected?: Selected; list: Summary[]; gap: boolean };
};

export function useArchive() {
  const worker = useRef<Worker | null>(null);
  const revision = useRef(0);
  const [files, setFiles] = useState<File[]>([]);
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<Summary[]>([]);
  const [result, setResult] = useState<Output>();
  const [report, setReport] = useState<Verification>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [progress, setProgress] = useState<number>();
  const [branches, setBranches] = useState(true);
  const reset = () => {
    revision.current++;
    worker.current?.terminate();
    worker.current = null;
    setResult(undefined);
    setReport(undefined);
    setBusy('');
    setProgress(undefined);
    setError('');
    setBranches(true);
  };
  useEffect(
    () => () => {
      revision.current++;
      worker.current?.terminate();
    },
    [],
  );
  const changeQuery = (q: string) => {
    reset();
    setQuery(q);
  };
  const choose = (files: File[]) => {
    if (!files.length) return;
    reset();
    setItems([]);
    setFiles(files);
  };
  const clear = () => {
    reset();
    setItems([]);
    setQuery('');
    setFiles([]);
  };
  const scan = (input = files, value = query) => {
    reset();
    const t = targetOf(value);
    if (!input.length) return setError('请先选择 ChatGPT 备份文件。');
    if (value.trim() && !t) return setError('链接或 ID 无效，清空后可按标题查找。');
    if (t?.share) return setError('分享链接可能使用另一套 ID，请使用原会话链接。');
    const rev = revision.current;
    setBusy('正在浏览器中读取备份…');
    setProgress(0);
    const task = new Worker(new URL('../archive-worker.js', import.meta.url), { type: 'module' });
    worker.current = task;
    const finish = () => {
      task.terminate();
      worker.current = null;
      setProgress(undefined);
      setBusy('');
    };
    task.onerror = () => {
      if (rev !== revision.current) return;
      finish();
      setError('文件读取失败，请检查文件或选择已解压的 JSON。');
    };
    task.onmessage = async ({ data }: MessageEvent<ArchiveEvent>) => {
      if (rev !== revision.current) return;
      if (data.progress !== undefined) {
        setProgress(data.progress);
        return;
      }
      finish();
      const output = data.result;
      if (!output) return setError(data.error || '未找到可读取的会话。');
      if (!output.selected) {
        setItems(output.list);
        if (output.gap) setError('分卷可能不连续，请检查所选备份。');
        return;
      }
      const record = { ...output.selected, gap: output.gap };
      setBusy('正在核对当前分支…');
      try {
        const meta = await convert('preview', record);
        if (rev === revision.current) setResult({ record, meta });
      } catch (e) {
        if (rev === revision.current) {
          setResult({ record });
          setError(message(e));
        }
      } finally {
        if (rev === revision.current) setBusy('');
      }
    };
    task.postMessage({ files: input, id: t?.id || '' });
  };
  const pick = (id: string) => {
    setQuery(id);
    scan(files, id);
  };
  const demo = () => {
    const input = [new File([JSON.stringify(sample)], 'example.json', { type: 'application/json' })];
    choose(input);
    setQuery(sample.id);
    scan(input, sample.id);
  };
  const generate = async (file?: File) => {
    if (!result?.meta || busy) return;
    const { record, meta } = result,
      rev = revision.current;
    setError('');
    setBusy(file ? '正在对比网页和备份…' : '正在生成 Markdown…');
    try {
      if (file) {
        setReport(undefined);
        if (file.size > 64 * 1024 * 1024) throw Error('文件超过 64 MiB。');
        const [text, ref] = await Promise.all([file.text(), convert('reference', record)]);
        if (rev === revision.current) setReport(verifyExport(text, ref) as Verification);
      } else {
        const md = await convert('markdown', record, branches);
        if (rev === revision.current)
          save(md, basename(record.title, record.id) + (meta.warnings.length ? '_待核对' : '') + '.md');
      }
    } catch (err) {
      if (rev === revision.current) setError(message(err));
    } finally {
      if (rev === revision.current) setBusy('');
    }
  };
  return {
    files,
    query,
    items,
    result,
    report,
    progress,
    busy,
    error,
    branches,
    setBranches,
    changeQuery,
    choose,
    clear,
    scan: () => scan(),
    cancel: reset,
    pick,
    demo,
    generate,
  };
}
