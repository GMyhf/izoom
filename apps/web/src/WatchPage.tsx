import type Hls from 'hls.js';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { CLOSE, formatMeetingNumber, LIMITS, type Command, type User } from '@izoom/shared';
import { api, errorText, RequestError } from './api.ts';
import { navigate } from './App.tsx';
import { HandIcon, LeaveIcon } from './icons.tsx';
import { MeetingLink } from './link.ts';
import { loadPrefs, savePrefs } from './media.ts';
import { Chat } from './room/Chat.tsx';
import { MeetingContext } from './room/context.ts';
import { Questions } from './room/Questions.tsx';

type Phase =
  | { kind: 'form'; error?: string }
  | { kind: 'busy'; text: string }
  | { kind: 'watching'; title: string; meetingId: string; link: MeetingLink }
  | { kind: 'left'; title: string; canReturn: boolean };

const CLOSED_TEXT: Record<number, string> = {
  [CLOSE.removed]: '你已被移出直播',
  [CLOSE.ended]: '直播已结束',
  [CLOSE.replaced]: '你已在另一个窗口打开了这场直播',
  [CLOSE.badTicket]: '观看凭据已失效',
};
const passcodeFromUrl = () => new URLSearchParams(location.hash.slice(1)).get('pwd') ?? '';

export function WatchPage({ number, user }: { number: string; user: User | null }) {
  const [phase, setPhase] = useState<Phase>({ kind: 'form' });
  const [name, setName] = useState(() => loadPrefs().name || user?.displayName || '');
  const [passcode, setPasscode] = useState(passcodeFromUrl);
  const abort = useRef<AbortController | null>(null);
  const link = useRef<MeetingLink | null>(null);
  const ticketKey = `izoom.watch.${number}`;

  const enter = async () => {
    abort.current?.abort();
    link.current?.close();
    const { signal } = (abort.current = new AbortController());
    savePrefs({ ...loadPrefs(), name });
    setPhase({ kind: 'busy', text: '正在进入…' });
    try {
      for (;;) {
        const result = await api.watch(number, { name, passcode, ticket: sessionStorage.getItem(ticketKey) ?? undefined }, signal);
        if (result.status === 'ok') {
          sessionStorage.setItem(ticketKey, result.ticket);
          link.current = new MeetingLink(result.ticket);
          setPhase({ kind: 'watching', title: result.title, meetingId: result.meetingId, link: link.current });
          return;
        }
        setPhase({
          kind: 'busy',
          text: result.status === 'offline' ? `“${result.title}”还没有开播，开始后会自动播放。` : `观看人数已满，正在排队，你排在第 ${result.position} 位。`,
        });
        await new Promise((resolve) => setTimeout(resolve, 5000));
        if (signal.aborted) return;
      }
    } catch (error) {
      if (signal.aborted) return;
      setPhase(error instanceof RequestError && ['meeting-ended', 'removed'].includes(error.code)
        ? { kind: 'left', title: error.message, canReturn: false }
        : { kind: 'form', error: errorText(error) });
    }
  };

  useEffect(() => {
    // 刷新页面，或刚从台上回到观众席：直接接着看
    if (sessionStorage.getItem(ticketKey) && name) void enter();
    const onHash = () => setPasscode(passcodeFromUrl());
    addEventListener('hashchange', onHash);
    return () => {
      removeEventListener('hashchange', onHash);
      abort.current?.abort();
      link.current?.close();
    };
  }, []);

  if (phase.kind === 'watching') {
    return (
      <Watching
        number={number} title={phase.title} meetingId={phase.meetingId} link={phase.link}
        onLeave={(code) => {
          link.current?.close();
          sessionStorage.removeItem(ticketKey);
          setPhase({ kind: 'left', title: code === undefined ? '你已离开直播' : (CLOSED_TEXT[code] ?? '直播连接已断开'), canReturn: code === undefined || code === CLOSE.replaced || code === CLOSE.badTicket });
        }}
      />
    );
  }
  if (phase.kind === 'busy') {
    return <div className="page-center"><p role="status">{phase.text}</p><button onClick={() => { abort.current?.abort(); setPhase({ kind: 'form' }); }}>取消</button></div>;
  }
  if (phase.kind === 'left') {
    return (
      <div className="page-center">
        <h1>{phase.title}</h1>
        <div className="row">
          {phase.canReturn && <button className="primary" onClick={() => setPhase({ kind: 'form' })}>重新观看</button>}
          <button onClick={() => navigate('/')}>回到首页</button>
        </div>
      </div>
    );
  }
  const submit = (event: FormEvent) => { event.preventDefault(); void enter(); };
  return (
    <div className="page-center">
      <form className="panel watch-form" onSubmit={submit}>
        <h1>观看直播 <span className="num">{formatMeetingNumber(number)}</span></h1>
        <label>你的名字<input required autoFocus maxLength={LIMITS.name} value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label>观看密码<input required inputMode="numeric" autoComplete="off" value={passcode} onChange={(e) => setPasscode(e.target.value.trim())} /></label>
        {phase.error && <p className="error" role="alert">{phase.error}</p>}
        <button className="primary" disabled={!name.trim() || !passcode}>开始观看</button>
      </form>
    </div>
  );
}

function Watching({ number, title, meetingId, link, onLeave }: {
  number: string; title: string; meetingId: string; link: MeetingLink; onLeave: (code?: number) => void;
}) {
  const { state, chat, connected } = useSyncExternalStore(link.subscribe, link.getSnapshot);
  const [tab, setTab] = useState<'chat' | 'questions'>('chat');
  const [toast, setToast] = useState('');
  const send = useCallback(async (cmd: Command) => {
    try {
      await link.send(cmd);
      return true;
    } catch (error) {
      setToast(errorText(error));
      return false;
    }
  }, [link]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(''), 5000);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => link.subscribe(() => { if (link.closeCode !== undefined) onLeave(link.closeCode); }), [link]);
  const context = useMemo(() => ({ link, state, hands: new Set<string>(), reactions: new Map(), saving: false, send }), [link, state, send]);

  const invited = state && state.self.role !== 'viewer';
  const handUp = !!state?.people[0]?.handAt;
  const goOnStage = () => {
    // 同一个凭据换到会议页使用
    sessionStorage.setItem(`izoom.ticket.${number}`, link.ticket);
    navigate(`/j/${number}`);
  };

  return (
    <MeetingContext.Provider value={context}>
      <div className="room watch" data-testid="watch">
        <header className="room-bar">
          <strong>{title}</strong>
          {state?.program.live === 'on' && <span className="on-air">● 直播中，{state.program.viewers} 人观看</span>}
          {state && !connected && <span className="reconnecting" role="status">网络不稳，正在重连…</span>}
        </header>
        {invited && (
          <div className="banner" role="alert">主持人请你上台发言
            <button className="primary" onClick={goOnStage}>去发言</button>
            <button onClick={() => send({ type: 'demote', identity: state.self.identity })}>先不了</button>
          </div>
        )}
        <div className="room-body">
          <div className="stage">
            {state?.program.liveId
              ? <Player key={state.program.liveId} src={`/api/live/${meetingId}/master.m3u8`} low={state.program.low} />
              : <div className="player-empty muted" role="status">{!state ? '正在连接…' : state.program.live === 'off' ? '直播已暂停，恢复后会自动继续。' : '直播正在启动…'}</div>}
          </div>
          <aside className="side" aria-label="互动">
            <div className="tabs" role="tablist">
              <button role="tab" aria-selected={tab === 'chat'} onClick={() => setTab('chat')}>聊天</button>
              <button role="tab" aria-selected={tab === 'questions'} onClick={() => setTab('questions')}>提问</button>
            </div>
            {tab === 'chat' ? <Chat messages={chat} /> : <Questions />}
          </aside>
        </div>
        <div className="toasts" role="status">{toast && <div className="toast">{toast}</div>}</div>
        <footer className="controls">
          <button className={handUp ? 'active' : ''} disabled={!state || !!invited} onClick={() => send({ type: 'hand', up: !handUp })}><HandIcon /><span>{handUp ? '取消申请' : '申请发言'}</span></button>
          <div className="split"><button className="leave" onClick={() => onLeave()}><LeaveIcon /><span>离开</span></button></div>
        </footer>
      </div>
    </MeetingContext.Provider>
  );
}

function Player({ src, low }: { src: string; low: boolean }) {
  const video = useRef<HTMLVideoElement>(null);
  const hls = useRef<Hls | null>(null);
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const element = video.current!;
    let stale = false;
    const play = () => element.play().catch(() => {
      // 浏览器不许自动出声：先静音播，让用户自己打开
      if (stale) return;
      element.muted = true;
      setMuted(true);
      element.play().catch(() => {});
    });
    void (async () => {
      const { default: HlsClass } = await import('hls.js');
      if (stale) return;
      if (!HlsClass.isSupported()) {
        // iPhone 用系统自带的播放器
        element.src = src;
        void play();
        return;
      }
      const player = new HlsClass({ liveSyncDurationCount: 3, liveMaxLatencyDurationCount: 8, maxLiveSyncPlaybackRate: 1.1, backBufferLength: 30 });
      hls.current = player;
      let recoveries = 0;
      player.on(HlsClass.Events.MANIFEST_PARSED, () => void play());
      player.on(HlsClass.Events.FRAG_LOADED, () => { recoveries = 0; setError(''); });
      player.on(HlsClass.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        if (data.type === HlsClass.ErrorTypes.MEDIA_ERROR && recoveries++ < 3) return player.recoverMediaError();
        setError('画面中断，正在重试…');
        setTimeout(() => { if (!stale) player.loadSource(src); }, 3000);
      });
      player.loadSource(src);
      player.attachMedia(element);
    })();
    return () => {
      stale = true;
      hls.current?.destroy();
      hls.current = null;
    };
  }, [src]);

  // 带宽紧张时，正在看高清的人也降下来
  useEffect(() => {
    const player = hls.current;
    if (player) player.autoLevelCapping = low ? player.levels.findIndex((l) => l.height <= 360) : -1;
  }, [low]);

  return (
    <div className="live-player">
      <video ref={video} playsInline controls />
      {error && <p className="player-note" role="status">{error}</p>}
      {muted && <button className="primary player-note" onClick={() => { video.current!.muted = false; setMuted(false); }}>打开声音</button>}
    </div>
  );
}
