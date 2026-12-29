import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatMeetingNumber, LIMITS, parseMeetingNumber, type Meeting, type SystemStatus, type User } from '@izoom/shared';
import { api, errorText, inviteLink, RequestError } from './api.ts';
import { navigate } from './App.tsx';
import { MyBoards } from './Boards.tsx';
import { MyRecords } from './Records.tsx';
import { MyRecordings } from './Recordings.tsx';

export function Home({ user, onUser }: { user: User | null; onUser: (user: User | null) => void }) {
  return (
    <div className="home">
      <header className="home-bar">
        <span className="brand">izoom</span>
        {user && (
          <span className="home-user">
            {user.displayName}
            <PasswordButton />
            <button className="link" onClick={() => api.logout().finally(() => onUser(null))}>退出登录</button>
          </span>
        )}
      </header>
      <main className="home-main">
        <JoinForm />
        {user ? <div className="home-column"><System /><MyMeetings onSignedOut={() => onUser(null)} /><MyRecords /><MyRecordings /><MyBoards /></div> : <LoginForm onUser={onUser} />}
      </main>
    </div>
  );
}

/** 录制、备份等后台功能出了问题时提醒主持人；一切正常就只留一行小字 */
function System() {
  const [status, setStatus] = useState<SystemStatus | null>(null);
  useEffect(() => {
    const load = () => api.system().then(setStatus, () => {});
    void load();
    const timer = setInterval(load, 60_000);
    return () => clearInterval(timer);
  }, []);
  if (status?.problems.length) {
    return (
      <section className="panel trouble" role="alert">
        <h2>系统需要处理</h2>
        <ul>{status.problems.map((text) => <li key={text}>{text}</li>)}</ul>
      </section>
    );
  }
  return status?.backupAt ? <p className="muted">系统正常，最近备份：{dateFormat.format(status.backupAt)}</p> : null;
}

function JoinForm() {
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    // 直接粘贴邀请链接也能进
    const link = /\/([jw])\/(\d{9})(#pwd=\d+)?/.exec(value);
    const number = link ? link[2] : parseMeetingNumber(value);
    if (!number) return setError('会议号是 9 位数字，也可以粘贴邀请链接');
    navigate(`/${link?.[1] ?? 'j'}/${number}${link?.[3] ?? ''}`);
  };
  return (
    <form className="panel" onSubmit={submit}>
      <h1>加入会议</h1>
      <label>会议号或邀请链接
        <input autoFocus value={value} onChange={(e) => { setValue(e.target.value); setError(''); }} placeholder="例如 123 456 789" />
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary" disabled={!value.trim()}>下一步</button>
    </form>
  );
}

function LoginForm({ onUser }: { onUser: (user: User) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      onUser(await api.login(username, password));
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  return (
    <form className="panel" onSubmit={submit}>
      <h2>主持人登录</h2>
      <p className="muted">召开会议需要登录；参加会议不用。</p>
      <label>用户名<input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoCapitalize="none" /></label>
      <label>密码<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <button disabled={busy || !username || !password}>{busy ? '登录中…' : '登录'}</button>
    </form>
  );
}

function PasswordButton() {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [message, setMessage] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await api.changePassword(current, next);
      setCurrent('');
      setNext('');
      setMessage('密码已更新，其他设备需要重新登录');
    } catch (e) {
      setMessage(errorText(e));
    }
  };
  if (!open) return <button className="link" onClick={() => setOpen(true)}>修改密码</button>;
  return (
    <div className="overlay" onClick={(e) => e.target === e.currentTarget && setOpen(false)}>
      <form className="panel" onSubmit={submit}>
        <h2>修改密码</h2>
        <label>当前密码<input type="password" autoFocus autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} /></label>
        <label>新密码（至少 {LIMITS.password} 位）<input type="password" autoComplete="new-password" minLength={LIMITS.password} value={next} onChange={(e) => setNext(e.target.value)} /></label>
        {message && <p role="status">{message}</p>}
        <div className="row"><button className="primary" disabled={!current || next.length < LIMITS.password}>保存</button><button type="button" onClick={() => setOpen(false)}>关闭</button></div>
      </form>
    </div>
  );
}

const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' });

/** datetime-local 需要本地时间字符串；默认下一个整点 */
function nextHour(): string {
  const date = new Date(Date.now() + 3600_000);
  date.setMinutes(0, 0, 0);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function MyMeetings({ onSignedOut }: { onSignedOut: () => void }) {
  const [meetings, setMeetings] = useState<Meeting[] | null>(null);
  const [error, setError] = useState('');
  const [scheduling, setScheduling] = useState(false);

  const fail = useCallback((e: unknown) => {
    if (e instanceof RequestError && e.status === 401) onSignedOut();
    else setError(errorText(e));
  }, [onSignedOut]);
  const reload = useCallback(() => api.meetings().then(setMeetings, fail), [fail]);
  useEffect(() => { reload(); }, [reload]);

  const startNow = async () => {
    try {
      const meeting = await api.createMeeting({ title: '' });
      navigate(`/j/${meeting.number}`);
    } catch (e) {
      fail(e);
    }
  };
  const remove = async (meeting: Meeting) => {
    if (!confirm(`删除“${meeting.title}”？邀请链接会失效，这场会议的白板和文字记录也会一起删除。`)) return;
    await api.deleteMeeting(meeting.id).catch(fail);
    reload();
  };

  return (
    <section className="panel">
      <h2>我的会议</h2>
      <div className="row">
        <button className="primary" onClick={startNow}>立即开会</button>
        <button onClick={() => setScheduling(!scheduling)} aria-expanded={scheduling}>预约会议</button>
      </div>
      {scheduling && <ScheduleForm onDone={() => { setScheduling(false); reload(); }} onError={fail} />}
      {error && <p className="error" role="alert">{error}</p>}
      {meetings?.length === 0 && <p className="muted">还没有会议。</p>}
      <ul className="meetings">
        {meetings?.map((meeting) => (
          <li key={meeting.id}>
            <div>
              <strong>{meeting.title}</strong>
              {meeting.status === 'live' && <span className="badge live">进行中</span>}
              <div className="muted">
                {meeting.scheduledAt ? `${dateFormat.format(meeting.scheduledAt)}，${meeting.durationMin} 分钟` : '即时会议'}
                {' · '}<span className="num">{formatMeetingNumber(meeting.number)}</span>
                {' · 密码 '}<span className="num">{meeting.passcode}</span>
              </div>
            </div>
            <div className="row">
              <button onClick={() => navigate(`/j/${meeting.number}`)}>进入</button>
              <CopyButton text={inviteText(meeting)} label="复制邀请" />
              {meeting.status !== 'live' && <button className="link danger" onClick={() => remove(meeting)}>删除</button>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ScheduleForm({ onDone, onError }: { onDone: () => void; onError: (e: unknown) => void }) {
  const [title, setTitle] = useState('');
  const [when, setWhen] = useState(nextHour);
  const [duration, setDuration] = useState(60);
  const [early, setEarly] = useState(false);
  const [waitingRoom, setWaitingRoom] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await api.createMeeting({ title, scheduledAt: new Date(when).getTime(), durationMin: duration, joinBeforeHost: early, waitingRoom });
      onDone();
    } catch (e) {
      onError(e);
    }
  };
  return (
    <form className="schedule" onSubmit={submit}>
      <label>主题<input autoFocus required maxLength={LIMITS.title} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
      <label>开始时间<input type="datetime-local" required value={when} onChange={(e) => setWhen(e.target.value)} /></label>
      <label>时长
        <select value={duration} onChange={(e) => setDuration(Number(e.target.value))}>
          {[30, 45, 60, 90, 120, 180, 240].map((m) => <option key={m} value={m}>{m} 分钟</option>)}
        </select>
      </label>
      <label className="check"><input type="checkbox" checked={early} onChange={(e) => setEarly(e.target.checked)} />允许参会者在我到场前进入</label>
      <label className="check"><input type="checkbox" checked={waitingRoom} onChange={(e) => setWaitingRoom(e.target.checked)} />启用等候室，逐个批准入会</label>
      <button className="primary">预约</button>
    </form>
  );
}

export function inviteText({ title, number, passcode, scheduledAt }: Pick<Meeting, 'title' | 'number' | 'passcode'> & { scheduledAt?: number | null }): string {
  return [
    `邀请你参加会议：${title}`,
    ...(scheduledAt ? [`时间：${dateFormat.format(scheduledAt)}`] : []),
    `点击加入：${inviteLink(number, passcode)}`,
    `会议号：${formatMeetingNumber(number)}`,
    `密码：${passcode}`,
  ].join('\n');
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState('');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState('已复制');
    } catch {
      setState('复制失败');
    }
    setTimeout(() => setState(''), 2000);
  };
  return <button type="button" onClick={copy} aria-live="polite">{state || label}</button>;
}
