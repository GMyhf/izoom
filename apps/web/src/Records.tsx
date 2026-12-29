import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { MeetingRecord, RecordInfo, TranscriptLine } from '@izoom/shared';
import { api, errorText } from './api.ts';
import { navigate } from './App.tsx';
import { CopyButton } from './Home.tsx';

const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const STATUS = { none: '没有纪要', queued: '纪要排队中', running: '正在写纪要', ready: '有纪要', failed: '纪要生成失败' };

export function MyRecords() {
  const [items, setItems] = useState<RecordInfo[]>([]);
  const [error, setError] = useState('');
  const reload = useCallback(() => api.records().then((list) => { setItems(list); setError(''); }, (e) => setError(errorText(e))), []);
  useEffect(() => { void reload(); }, [reload]);
  const pending = items.some((r) => r.minutes === 'queued' || r.minutes === 'running');
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(reload, 5000);
    return () => clearInterval(timer);
  }, [pending, reload]);
  if (items.length === 0 && !error) return null;
  return (
    <section className="panel">
      <h2>会议记录</h2>
      {error && <p className="error" role="alert">{error}</p>}
      <ul className="meetings">
        {items.map((r) => (
          <li key={r.meetingId}>
            <div>
              <strong>{r.title}</strong>
              <div className="muted">{dateFormat.format(r.startedAt)} · <span className="num">{r.lines}</span> 句 · {STATUS[r.minutes]}</div>
            </div>
            <div className="row">
              <button onClick={() => navigate(`/m/${r.meetingId}`)}>查看</button>
              <button className="link danger" onClick={() => {
                if (confirm(`删除“${r.title}”的文字稿和纪要？不能恢复。`)) api.deleteRecord(r.meetingId).then(reload, (e) => setError(errorText(e)));
              }}>删除</button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** 只认纪要里会出现的几种写法；其余按普通文字显示，不解析 HTML */
export function renderMarkdown(markdown: string): ReactNode[] {
  const out: ReactNode[] = [];
  let items: ReactNode[] = [];
  const closeList = () => {
    if (items.length) out.push(<ul key={`l${out.length}`} className="minutes-list">{items}</ul>);
    items = [];
  };
  markdown.split('\n').forEach((line, i) => {
    const todo = /^\s*[-*] \[( |x|X)\] (.*)/.exec(line);
    const bullet = /^\s*[-*] (.*)/.exec(line);
    if (todo) return void items.push(<li key={i} className="todo"><input type="checkbox" checked={todo[1] !== ' '} readOnly tabIndex={-1} aria-label={todo[1] === ' ' ? '未完成' : '已完成'} />{todo[2]}</li>);
    if (bullet) return void items.push(<li key={i}>{bullet[1]}</li>);
    if (!line.trim()) return;
    closeList();
    const heading = /^(#{1,3}) (.*)/.exec(line);
    if (heading) {
      const Tag = (['h1', 'h2', 'h3'] as const)[heading[1].length - 1];
      out.push(<Tag key={i}>{heading[2]}</Tag>);
    } else if (line.startsWith('> ')) out.push(<p key={i} className="muted">{line.slice(2)}</p>);
    else out.push(<p key={i}>{line}</p>);
  });
  closeList();
  return out;
}

const transcriptMarkdown = (lines: TranscriptLine[]) => lines.map((l) => `**${l.name}** ${timeFormat.format(l.startedAt)}  \n${l.text}`).join('\n\n');

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name.replace(/[\\/:*?"<>|]/g, '_') });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function RecordPage({ id }: { id: string }) {
  const [record, setRecord] = useState<MeetingRecord | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState('');
  const reload = useCallback(() => api.record(id).then((r) => { setRecord(r); setError(''); }, (e) => setError(errorText(e))), [id]);
  useEffect(() => { void reload(); }, [reload]);
  const status = record?.minutes.status;
  const pending = status === 'queued' || status === 'running';
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(reload, 3000);
    return () => clearInterval(timer);
  }, [pending, reload]);
  const run = async (action: () => Promise<unknown>) => {
    try {
      await action();
      await reload();
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    }
  };

  if (!record) return <div className="page-center">{error ? <h1>{error}</h1> : <span className="muted">加载中…</span>}<button onClick={() => navigate('/')}>回到首页</button></div>;
  const { minutes, lines, title } = record;
  const generate = () => {
    if (minutes.edited && !confirm('重新生成会覆盖你改过的纪要，确定吗？')) return;
    void run(() => api.makeMinutes(id));
  };
  const all = [minutes.markdown || `# ${title}`, '## 文字稿', transcriptMarkdown(lines)].join('\n\n');

  return (
    <main className="record">
      <header>
        <div><h1>{title}</h1><p className="muted">{dateFormat.format(record.startedAt)}</p></div>
        <div className="row">
          <button onClick={() => download(`${title}.md`, all)}>导出 Markdown</button>
          <button onClick={() => navigate('/')}>回到首页</button>
        </div>
      </header>
      {error && <p className="error" role="alert">{error}</p>}
      <section className="panel" aria-label="纪要">
        <div className="record-bar">
          <h2>纪要{minutes.edited && <span className="muted">（已修改）</span>}</h2>
          {draft === null && !pending && (
            <div className="row">
              {minutes.markdown && <><CopyButton text={minutes.markdown} label="复制" /><button onClick={() => setDraft(minutes.markdown)}>编辑</button></>}
              <button className={minutes.markdown ? '' : 'primary'} disabled={lines.length === 0} onClick={generate}>{minutes.markdown ? '重新生成' : '生成纪要'}</button>
            </div>
          )}
        </div>
        {status === 'queued' && <p role="status">正在排队，会在没有会议使用字幕时自动生成。<button className="link" onClick={() => run(() => api.makeMinutes(id))}>现在就生成</button></p>}
        {status === 'running' && <p role="status">正在写纪要，一小时的会议大约需要几分钟…</p>}
        {status === 'failed' && <p className="error">没有生成成功：{minutes.error}</p>}
        {draft !== null ? (
          <>
            <textarea className="minutes-editor" aria-label="编辑纪要" value={draft} onChange={(e) => setDraft(e.target.value)} />
            <div className="row">
              <button className="primary" onClick={async () => { if (await run(() => api.saveMinutes(id, draft))) setDraft(null); }}>保存</button>
              <button onClick={() => setDraft(null)}>取消</button>
            </div>
          </>
        ) : !pending && minutes.markdown && <article className="minutes">{renderMarkdown(minutes.markdown)}</article>}
      </section>
      <section className="panel" aria-label="文字稿">
        <h2>文字稿</h2>
        {lines.length === 0 && <p className="muted">没有内容。</p>}
        <ol className="transcript">
          {lines.map((l, i) => <Line key={l.id} line={l} showName={lines[i - 1]?.name !== l.name} onSave={(text) => run(() => api.editLine(id, l.id, text))} onDelete={() => run(() => api.deleteLine(id, l.id))} />)}
        </ol>
      </section>
    </main>
  );
}

function Line({ line, showName, onSave, onDelete }: { line: TranscriptLine; showName: boolean; onSave: (text: string) => Promise<boolean>; onDelete: () => void }) {
  const [text, setText] = useState<string | null>(null);
  return (
    <li>
      {showName && <strong>{line.name}</strong>}
      <time className="num muted">{timeFormat.format(line.startedAt)}</time>
      {text === null ? (
        <>
          <span>{line.text}</span>
          <span className="line-actions"><button className="link" onClick={() => setText(line.text)}>改</button><button className="link danger" onClick={onDelete}>删</button></span>
        </>
      ) : (
        <form className="row" onSubmit={async (e) => { e.preventDefault(); if (await onSave(text)) setText(null); }}>
          <textarea autoFocus rows={2} aria-label="修改这句" value={text} onChange={(e) => setText(e.target.value)} />
          <button className="primary" disabled={!text.trim()}>保存</button><button type="button" onClick={() => setText(null)}>取消</button>
        </form>
      )}
    </li>
  );
}
