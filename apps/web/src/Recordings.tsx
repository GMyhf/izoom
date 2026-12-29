import { useCallback, useEffect, useState } from 'react';
import type { Recording, SharedRecording } from '@izoom/shared';
import { api, errorText } from './api.ts';
import { navigate } from './App.tsx';
import { CopyButton } from './Home.tsx';

const dateFormat = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const STATUS = { recording: '录制中', processing: '处理中', ready: '', failed: '生成失败' };

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  const [h, m, sec] = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60];
  return h ? `${h} 小时 ${m} 分` : m ? `${m} 分 ${sec} 秒` : `${sec} 秒`;
}
const formatSize = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);

export function MyRecordings() {
  const [items, setItems] = useState<Recording[]>([]);
  const [playing, setPlaying] = useState<string | null>(null);
  const [error, setError] = useState('');
  const reload = useCallback(() => api.recordings().then((list) => { setItems(list); setError(''); }, (e) => setError(errorText(e))), []);
  useEffect(() => { void reload(); }, [reload]);
  // 有没处理完的就隔几秒看一次
  const pending = items.some((r) => r.status === 'recording' || r.status === 'processing');
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(reload, 4000);
    return () => clearInterval(timer);
  }, [pending, reload]);

  const run = async (action: () => Promise<unknown>) => {
    try {
      await action();
      await reload();
    } catch (e) {
      setError(errorText(e));
    }
  };
  if (items.length === 0 && !error) return null;
  return (
    <section className="panel">
      <h2>我的录像</h2>
      {error && <p className="error" role="alert">{error}</p>}
      <ul className="meetings">
        {items.map((r) => (
          <li key={r.id}>
            <div>
              <strong>{r.title}</strong>{STATUS[r.status] && <span className="badge">{STATUS[r.status]}</span>}
              <div className="muted">
                {dateFormat.format(r.startedAt)}
                {r.status === 'ready' && ` · ${formatDuration(r.durationMs)} · ${formatSize(r.size)}`}
                {r.status === 'ready' && ` · ${r.expiresAt ? `${dateFormat.format(r.expiresAt).split(' ')[0]}自动删除` : '永久保留'}`}
              </div>
            </div>
            <div className="row">
              {r.status === 'ready' && (
                <>
                  <button onClick={() => setPlaying(playing === r.id ? null : r.id)} aria-expanded={playing === r.id}>{playing === r.id ? '收起' : '播放'}</button>
                  <a className="button" href={`/api/recordings/${r.id}/file?download=1`}>下载</a>
                  {r.shareKey
                    ? <><CopyButton text={`${location.origin}/r/${r.shareKey}`} label="复制分享链接" /><button className="link" onClick={() => run(() => api.updateRecording(r.id, { shared: false }))}>取消分享</button></>
                    : <button onClick={() => run(() => api.updateRecording(r.id, { shared: true }))}>分享</button>}
                  <button className="link" onClick={() => run(() => api.updateRecording(r.id, { keep: r.expiresAt !== null }))}>{r.expiresAt ? '永久保留' : '改为到期删除'}</button>
                </>
              )}
              {(r.status === 'ready' || r.status === 'failed') && (
                <button className="link danger" onClick={() => { if (confirm(`删除录像“${r.title}”？不能恢复。`)) void run(() => api.deleteRecording(r.id)); }}>删除</button>
              )}
            </div>
            {playing === r.id && <video className="player" controls autoPlay playsInline src={`/api/recordings/${r.id}/file`} />}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function SharedPage({ shareKey }: { shareKey: string }) {
  const [info, setInfo] = useState<SharedRecording | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { api.shared(shareKey).then(setInfo, (e) => setError(errorText(e))); }, [shareKey]);
  if (error) return <div className="page-center"><h1>{error}</h1><button onClick={() => navigate('/')}>回到首页</button></div>;
  if (!info) return <div className="page-center muted">加载中…</div>;
  const file = `/api/shared/${shareKey}/file`;
  return (
    <main className="shared">
      <h1>{info.title}</h1>
      <p className="muted">{dateFormat.format(info.startedAt)} · {formatDuration(info.durationMs)}</p>
      <video className="player" controls playsInline src={file} />
      <a className="button" href={`${file}?download=1`}>下载</a>
    </main>
  );
}
