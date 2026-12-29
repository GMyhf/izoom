import { useEffect, useState } from 'react';
import { parseMeetingNumber, type User } from '@izoom/shared';
import { api } from './api.ts';
import { BoardPage } from './Boards.tsx';
import { Home } from './Home.tsx';
import { RecordPage } from './Records.tsx';
import { MeetingPage } from './MeetingPage.tsx';
import { SharedPage } from './Recordings.tsx';
import { WatchPage } from './WatchPage.tsx';

export function navigate(to: string): void {
  history.pushState(null, '', to);
  dispatchEvent(new PopStateEvent('popstate'));
}

export function App() {
  const [path, setPath] = useState(location.pathname);
  // undefined 表示还没查到登录状态
  const [user, setUser] = useState<User | null | undefined>(undefined);

  useEffect(() => {
    const update = () => setPath(location.pathname);
    addEventListener('popstate', update);
    api.me().then(setUser, () => setUser(null));
    return () => removeEventListener('popstate', update);
  }, []);

  if (user === undefined) return <div className="page-center muted">加载中…</div>;
  const [, page, value = ''] = /^\/([jwrbm])\/([^/]+)\/?$/.exec(path) ?? [];
  if (page === 'r') return <SharedPage key={value} shareKey={value} />;
  if (page === 'b') return <BoardPage key={value} id={value} />;
  if (page === 'm') return <RecordPage key={value} id={value} />;
  const number = page ? parseMeetingNumber(decodeURIComponent(value)) : null;
  if (number && page === 'j') return <MeetingPage key={number} number={number} user={user} />;
  if (number) return <WatchPage key={number} number={number} user={user} />;
  return <Home user={user} onUser={setUser} />;
}
