import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import type { BoardElement, BoardInfo } from '@izoom/shared';
import { api, errorText } from './api.ts';
import { navigate } from './App.tsx';

const SavedBoard = lazy(() => import('./room/Board.tsx').then((m) => ({ default: m.SavedBoard })));
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export function MyBoards() {
  const [items, setItems] = useState<BoardInfo[]>([]);
  const [error, setError] = useState('');
  const reload = useCallback(() => api.boards().then(setItems, (e) => setError(errorText(e))), []);
  useEffect(() => { void reload(); }, [reload]);
  if (items.length === 0 && !error) return null;
  return (
    <section className="panel">
      <h2>我的白板</h2>
      {error && <p className="error" role="alert">{error}</p>}
      <ul className="meetings">
        {items.map((b) => (
          <li key={b.meetingId}>
            <div><strong>{b.title}</strong><div className="muted">{dateFormat.format(b.updatedAt)} 保存</div></div>
            <div className="row">
              <button onClick={() => navigate(`/b/${b.meetingId}`)}>查看</button>
              <button className="link danger" onClick={() => {
                if (confirm(`删除“${b.title}”的白板？不能恢复。`)) api.deleteBoard(b.meetingId).then(reload, (e) => setError(errorText(e)));
              }}>删除</button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function BoardPage({ id }: { id: string }) {
  const [board, setBoard] = useState<{ title: string; elements: BoardElement[] } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { api.board(id).then(setBoard, (e) => setError(errorText(e))); }, [id]);
  if (error) return <div className="page-center"><h1>{error}</h1><button onClick={() => navigate('/')}>回到首页</button></div>;
  if (!board) return <div className="page-center muted">加载中…</div>;
  return (
    <div className="saved-board">
      <header className="home-bar"><strong>{board.title}</strong><span className="muted">左上角菜单可导出图片</span><button onClick={() => navigate('/')}>回到首页</button></header>
      <Suspense fallback={<p className="muted">正在打开白板…</p>}><div className="board-canvas"><SavedBoard elements={board.elements} /></div></Suspense>
    </div>
  );
}
