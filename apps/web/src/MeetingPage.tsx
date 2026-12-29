import { DisconnectReason, RoomEvent, type Room } from 'livekit-client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { CLOSE, formatMeetingNumber, type JoinResponse, type RoomToken, type User } from '@izoom/shared';
import { api, errorText, RequestError } from './api.ts';
import { navigate } from './App.tsx';
import { MeetingLink } from './link.ts';
import { applyBlur, createRoom, deviceErrorText, loadPrefs, savePrefs, type Prefs } from './media.ts';
import { Prejoin } from './room/Prejoin.tsx';
import { RoomView } from './room/RoomView.tsx';
import { isSaving, weakHardware } from './room/useSaver.ts';

type Joined = Extract<JoinResponse, { status: 'ok' }>;
type Phase =
  | { kind: 'prejoin'; error?: string }
  | { kind: 'joining' }
  | { kind: 'waiting'; title: string; text: string }
  | { kind: 'in'; room: Room; link: MeetingLink; info: Joined; notices: string[] }
  | { kind: 'rejoining' }
  | { kind: 'moving'; text: string }
  | { kind: 'left'; title: string; canRejoin: boolean };

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

const passcodeFromUrl = () => new URLSearchParams(location.hash.slice(1)).get('pwd') ?? '';

/** 开会期间可能换过设备，换房间时用最新的 */
const loadDevicePrefs = () => {
  const { micId, camId, speakerId } = loadPrefs();
  return { micId, camId, speakerId };
};

const LEFT_TEXT: Partial<Record<DisconnectReason, string>> = {
  [DisconnectReason.CLIENT_INITIATED]: '你已离开会议',
  [DisconnectReason.ROOM_DELETED]: '主持人已结束会议',
  [DisconnectReason.PARTICIPANT_REMOVED]: '你已被移出会议',
  [DisconnectReason.DUPLICATE_IDENTITY]: '你已在另一个窗口进入了这场会议',
};

/** 在等候室里被断开的原因 */
class WaitingEnded extends Error {}
const WAITING_TEXT: Record<number, string> = {
  [CLOSE.removed]: '主持人没有同意你进入这场会议',
  [CLOSE.ended]: '会议已结束',
  [CLOSE.replaced]: '你已在另一个窗口进入了这场会议',
};

export function MeetingPage({ number, user }: { number: string; user: User | null }) {
  const [phase, setPhase] = useState<Phase>({ kind: 'prejoin' });
  const [prefs, setPrefs] = useState<Prefs>(() => {
    const saved = loadPrefs();
    return { ...saved, name: saved.name || user?.displayName || '' };
  });
  const [passcode, setPasscode] = useState(passcodeFromUrl);
  const abort = useRef<AbortController | null>(null);
  const roomRef = useRef<Room | null>(null);
  const linkRef = useRef<MeetingLink | null>(null);
  const ticketKey = `izoom.ticket.${number}`;

  useEffect(() => () => {
    abort.current?.abort();
    roomRef.current?.disconnect();
    linkRef.current?.close();
  }, []);

  // 停在本页时又点了同一会议的邀请链接：只有 # 后面变化，页面不会重新加载
  useEffect(() => {
    const onHash = () => {
      setPasscode(passcodeFromUrl());
      setPhase((old) => (old.kind === 'left' ? { kind: 'prejoin' } : old));
    };
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);

  const updatePrefs = useCallback((change: Partial<Prefs>) => setPrefs((old) => {
    const next = { ...old, ...change };
    savePrefs(next);
    return next;
  }), []);

  /** 取得与后端的会议内连接；断开的或属于别的身份的换成新的 */
  const openLink = (ticket: string): MeetingLink => {
    const old = linkRef.current;
    if (old && old.ticket === ticket && old.closeCode === undefined) return old;
    old?.close();
    const link = new MeetingLink(ticket);
    // 主持人安排了分组、换组或收回：跟着换房间
    link.subscribe(() => {
      if (linkRef.current !== link) return;
      if (link.closeCode === CLOSE.ended) meetingEnded();
      else void followRoom();
    });
    return (linkRef.current = link);
  };
  const closeLink = (code?: number) => {
    linkRef.current?.close(code);
    linkRef.current = null;
  };

  /** 后端说会议已结束就直接退出，不等音视频那边断开：网络不好时可能要等很久 */
  const meetingEnded = () => {
    const room = roomRef.current;
    // 还没进房间时，由正在进行的入会流程处理
    if (!room) return;
    abort.current?.abort();
    roomRef.current = null;
    currentRoom.current = null;
    closeLink();
    setPhase({ kind: 'left', title: LEFT_TEXT[DisconnectReason.ROOM_DELETED]!, canRejoin: false });
    void room.disconnect();
  };

  /** 申请入会；主持人没到或在等候室时一直等 */
  const requestJoin = async (current: Prefs, signal: AbortSignal): Promise<Joined> => {
    for (;;) {
      const result = await api.join(number, {
        name: current.name, passcode, ticket: sessionStorage.getItem(ticketKey) ?? undefined,
      }, signal);
      if (result.status === 'ok') {
        sessionStorage.setItem(ticketKey, result.ticket);
        return result;
      }
      if (result.status === 'waiting-room') {
        sessionStorage.setItem(ticketKey, result.ticket);
        setPhase({ kind: 'waiting', title: result.title, text: '你在等候室，主持人会让你进来。' });
        const code = await openLink(result.ticket).admitted(signal);
        // 凭据失效说明会议中途散场，重新申请即可
        if (code !== null && code !== CLOSE.badTicket) throw new WaitingEnded(WAITING_TEXT[code]);
        if (code !== null) await wait(2000, signal);
        continue;
      }
      setPhase({ kind: 'waiting', title: result.title, text: '主持人还没到，开始后会自动进入。' });
      await wait(4000, signal);
    }
  };

  /** 当前所在房间（0 为主会场）；null 表示不在任何房间 */
  const currentRoom = useRef<number | null>(null);
  const session = useRef<{ info: Joined; prefs: Prefs; signal: AbortSignal } | null>(null);
  /** 正在连接房间的那次会话；避免同时连两个房间 */
  const connecting = useRef<AbortSignal | null>(null);

  const enter = async (current: Prefs, signal: AbortSignal): Promise<void> => {
    const info = await requestJoin(current, signal);
    session.current = { info, prefs: current, signal };
    connecting.current = signal;
    const link = openLink(info.ticket);
    const connected = await connectRoom(info, current, signal).finally(() => {
      if (connecting.current === signal) connecting.current = null;
    });
    if (connected) setPhase({ kind: 'in', ...connected, link, info });
    // 连接期间可能又被换了组
    void followRoom();
  };

  /** 连上一个房间并按开关状态打开设备；期间被取消则返回 null */
  const connectRoom = async (target: RoomToken, current: Prefs, signal: AbortSignal): Promise<{ room: Room; notices: string[] } | null> => {
    const saving = isSaving(current.saver);
    const room = createRoom(current, saving);
    try {
      await room.connect(location.origin.replace(/^http/, 'ws'), target.token);
    } catch (error) {
      await room.disconnect();
      throw error;
    }
    if (signal.aborted) {
      await room.disconnect();
      return null;
    }
    roomRef.current = room;
    currentRoom.current = target.room;

    room.once(RoomEvent.Disconnected, (reason) => {
      // 自己换房间时已经把 roomRef 指向别处
      if (roomRef.current !== room) return;
      roomRef.current = null;
      currentRoom.current = null;
      if (signal.aborted) return;
      const self = linkRef.current?.closeCode === undefined ? linkRef.current?.snapshot.state?.self : undefined;
      if (reason === DisconnectReason.PARTICIPANT_REMOVED && self?.role === 'viewer') {
        // 被请回观众席，凭据继续有效
        sessionStorage.setItem(`izoom.watch.${number}`, linkRef.current!.ticket);
        sessionStorage.removeItem(ticketKey);
        return navigate(`/w/${number}`);
      }
      // 换组时动作慢了，被服务器从旧房间断开
      const evicted = reason === DisconnectReason.PARTICIPANT_REMOVED || reason === DisconnectReason.ROOM_DELETED;
      if (evicted && self && self.room !== target.room) return void followRoom();
      const text = reason === undefined ? undefined : LEFT_TEXT[reason];
      if (text) {
        closeLink(reason === DisconnectReason.ROOM_DELETED ? CLOSE.ended : undefined);
        setPhase({ kind: 'left', title: text, canRejoin: reason !== DisconnectReason.ROOM_DELETED && reason !== DisconnectReason.PARTICIPANT_REMOVED });
      } else {
        // 网络中断或服务器重启：用原身份自动重进，并恢复断线前的开关状态
        void rejoin({ ...current, ...deviceState.current });
      }
    });

    // 麦克风和摄像头各自失败互不影响，也不妨碍入会
    const notices: string[] = [];
    if (saving && current.saver === 'auto' && weakHardware && !toldWeak.current) {
      toldWeak.current = true;
      notices.push('这台电脑配置较低，已开启省电模式：画面质量降低，优先保证声音。可在视频设置里更改');
    }
    // 省电模式下不开虚化
    const blur = current.blur && !saving;
    const me = room.localParticipant;
    const mic = current.mic && target.rights.speak;
    if (current.mic && !mic) notices.push('主持人已关闭自行发言，需要发言请举手');
    deviceState.current = { mic, cam: current.cam, blur };
    await Promise.all([
      mic && me.setMicrophoneEnabled(true).catch((e) => {
        deviceState.current.mic = false;
        notices.push(deviceErrorText(e, '麦克风'));
      }),
      current.cam && me.setCameraEnabled(true).then(async (publication) => {
        if (blur && publication?.videoTrack) {
          await applyBlur(publication.videoTrack as Parameters<typeof applyBlur>[0], true)
            .catch((e) => notices.push(`背景虚化没有生效：${errorText(e)}`));
        }
      }).catch((e) => {
        deviceState.current.cam = false;
        notices.push(deviceErrorText(e, '摄像头'));
      }),
    ]);
    return !signal.aborted && roomRef.current === room ? { room, notices } : null;
  };

  /** 所在房间与安排不一致时换过去 */
  const followRoom = async (): Promise<void> => {
    const link = linkRef.current;
    const wanted = link?.snapshot.state?.self.room;
    if (!link || !session.current || wanted === undefined || session.current.signal.aborted || connecting.current === session.current.signal) return;
    if (roomRef.current && currentRoom.current === wanted) return;
    const { info, prefs: joined, signal } = session.current;
    connecting.current = signal;
    const old = roomRef.current;
    roomRef.current = null;
    currentRoom.current = null;
    const name = wanted === 0 ? '主会场' : (link.snapshot.state?.breakout?.names[wanted - 1] ?? '小组');
    setPhase({ kind: 'moving', text: wanted === 0 ? '正在回到主会场…' : `正在进入“${name}”…` });
    let failed: unknown;
    try {
      await old?.disconnect();
      const target = await api.room(number, link.ticket, signal);
      const connected = await connectRoom(target, { ...joined, ...loadDevicePrefs(), ...deviceState.current }, signal);
      if (connected) setPhase({ kind: 'in', ...connected, link, info });
    } catch (error) {
      failed = error;
    } finally {
      if (connecting.current === signal) connecting.current = null;
    }
    if (signal.aborted) return;
    if (failed) void rejoin({ ...joined, ...deviceState.current });
    else void followRoom();
  };

  /** 低配电脑的说明只在第一次入会时显示 */
  const toldWeak = useRef(false);
  const deviceState = useRef({ mic: false, cam: false, blur: false });

  const newAttempt = () => {
    abort.current?.abort();
    abort.current = new AbortController();
    return abort.current.signal;
  };

  const join = async () => {
    const signal = newAttempt();
    setPhase({ kind: 'joining' });
    try {
      await enter(prefs, signal);
    } catch (error) {
      if (signal.aborted) return;
      closeLink();
      const final = error instanceof WaitingEnded || (error instanceof RequestError && ['meeting-ended', 'removed'].includes(error.code));
      setPhase(final
        ? { kind: 'left', title: error.message, canRejoin: false }
        : { kind: 'prejoin', error: error instanceof RequestError ? error.message : `连接会议失败：${errorText(error)}` });
    }
  };

  const rejoin = async (current: Prefs) => {
    const signal = newAttempt();
    setPhase({ kind: 'rejoining' });
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        await wait(Math.min(1000 * 2 ** attempt, 10_000), signal);
        await enter(current, signal);
        return;
      } catch (error) {
        if (signal.aborted) return;
        // 服务器明确拒绝就不再重试；连不上则继续
        if (error instanceof WaitingEnded || (error instanceof RequestError && error.status >= 400 && error.status < 500)) {
          closeLink();
          return setPhase({ kind: 'left', title: error.message, canRejoin: false });
        }
      }
    }
    closeLink();
    setPhase({ kind: 'left', title: '网络中断，没能重新连上', canRejoin: true });
  };

  const cancel = () => {
    abort.current?.abort();
    closeLink();
    setPhase({ kind: 'prejoin' });
  };

  switch (phase.kind) {
    case 'in':
      return (
        <RoomView
          key={phase.room.name}
          room={phase.room} link={phase.link} info={phase.info} initialNotices={phase.notices} prefs={prefs} onPrefs={updatePrefs}
          onDeviceState={(change) => Object.assign(deviceState.current, change)} deviceState={() => deviceState.current}
        />
      );
    case 'waiting':
      return (
        <div className="page-center">
          <h1>{phase.title}</h1>
          <p role="status">{phase.text}</p>
          <button onClick={cancel}>返回</button>
        </div>
      );
    case 'moving':
      return <div className="page-center"><h1 role="status">{phase.text}</h1></div>;
    case 'rejoining':
      return (
        <div className="page-center">
          <h1>正在重新连接…</h1>
          <p className="muted">网络恢复后会自动回到会议。</p>
          <button onClick={() => { abort.current?.abort(); closeLink(); setPhase({ kind: 'left', title: '你已离开会议', canRejoin: true }); }}>离开</button>
        </div>
      );
    case 'left':
      return (
        <div className="page-center">
          <h1>{phase.title}</h1>
          <div className="row">
            {phase.canRejoin && <button className="primary" onClick={() => setPhase({ kind: 'prejoin' })}>重新加入</button>}
            <button onClick={() => navigate('/')}>回到首页</button>
          </div>
        </div>
      );
    default:
      return (
        <Prejoin
          title={`会议 ${formatMeetingNumber(number)}`} prefs={prefs} onPrefs={updatePrefs}
          passcode={passcode} onPasscode={setPasscode} busy={phase.kind === 'joining'}
          error={phase.kind === 'prejoin' ? phase.error : undefined} onJoin={join} onBack={() => navigate('/')}
        />
      );
  }
}
