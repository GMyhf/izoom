import { DisconnectReason, RoomEvent, type Room } from 'livekit-client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { CLOSE, formatMeetingNumber, type JoinResponse, type User } from '@izoom/shared';
import { api, errorText, RequestError } from './api.ts';
import { navigate } from './App.tsx';
import { MeetingLink } from './link.ts';
import { applyBlur, createRoom, deviceErrorText, loadPrefs, savePrefs, type Prefs } from './media.ts';
import { Prejoin } from './room/Prejoin.tsx';
import { RoomView } from './room/RoomView.tsx';

type Joined = Extract<JoinResponse, { status: 'ok' }>;
type Phase =
  | { kind: 'prejoin'; error?: string }
  | { kind: 'joining' }
  | { kind: 'waiting'; title: string; text: string }
  | { kind: 'in'; room: Room; link: MeetingLink; info: Joined; notices: string[] }
  | { kind: 'rejoining' }
  | { kind: 'left'; title: string; canRejoin: boolean };

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

const passcodeFromUrl = () => new URLSearchParams(location.hash.slice(1)).get('pwd') ?? '';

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
    return (linkRef.current = new MeetingLink(ticket));
  };
  const closeLink = () => {
    linkRef.current?.close();
    linkRef.current = null;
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

  const enter = async (current: Prefs, signal: AbortSignal): Promise<void> => {
    const info = await requestJoin(current, signal);
    const link = openLink(info.ticket);
    const room = createRoom(current);
    try {
      await room.connect(location.origin.replace(/^http/, 'ws'), info.token);
    } catch (error) {
      await room.disconnect();
      throw error;
    }
    if (signal.aborted) {
      await room.disconnect();
      return;
    }
    roomRef.current = room;

    room.once(RoomEvent.Disconnected, (reason) => {
      roomRef.current = null;
      if (signal.aborted) return;
      if (reason === DisconnectReason.PARTICIPANT_REMOVED && linkRef.current?.snapshot.state?.self.role === 'viewer') {
        // 被请回观众席，凭据继续有效
        sessionStorage.setItem(`izoom.watch.${number}`, linkRef.current.ticket);
        sessionStorage.removeItem(ticketKey);
        return navigate(`/w/${number}`);
      }
      const text = reason === undefined ? undefined : LEFT_TEXT[reason];
      if (text) {
        closeLink();
        setPhase({ kind: 'left', title: text, canRejoin: reason !== DisconnectReason.ROOM_DELETED && reason !== DisconnectReason.PARTICIPANT_REMOVED });
      } else {
        // 网络中断或服务器重启：用原身份自动重进，并恢复断线前的开关状态
        void rejoin({ ...current, ...deviceState.current });
      }
    });

    // 麦克风和摄像头各自失败互不影响，也不妨碍入会
    const notices: string[] = [];
    const me = room.localParticipant;
    const mic = current.mic && info.rights.speak;
    if (current.mic && !mic) notices.push('主持人已关闭自行发言，需要发言请举手');
    deviceState.current = { mic, cam: current.cam, blur: current.blur };
    await Promise.all([
      mic && me.setMicrophoneEnabled(true).catch((e) => {
        deviceState.current.mic = false;
        notices.push(deviceErrorText(e, '麦克风'));
      }),
      current.cam && me.setCameraEnabled(true).then(async (publication) => {
        if (current.blur && publication?.videoTrack) {
          await applyBlur(publication.videoTrack as Parameters<typeof applyBlur>[0], true)
            .catch((e) => notices.push(`背景虚化没有生效：${errorText(e)}`));
        }
      }).catch((e) => {
        deviceState.current.cam = false;
        notices.push(deviceErrorText(e, '摄像头'));
      }),
    ]);
    if (!signal.aborted && roomRef.current === room) setPhase({ kind: 'in', room, link, info, notices });
  };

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
          room={phase.room} link={phase.link} info={phase.info} initialNotices={phase.notices} prefs={prefs} onPrefs={updatePrefs}
          onDeviceState={(change) => Object.assign(deviceState.current, change)}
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
