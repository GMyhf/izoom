import { RoomAudioRenderer, RoomContext, useConnectionState, useLocalParticipant, useParticipants, useRemoteParticipants } from '@livekit/components-react';
import { ConnectionState, ParticipantEvent, RoomEvent, Track, type LocalVideoTrack, type Room, type TrackPublication } from 'livekit-client';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { CLOSE, formatMeetingNumber, isManager, REACTIONS, type Command, type JoinResponse } from '@izoom/shared';
import { api, errorText, RequestError, watchLink } from '../api.ts';
import { CopyButton, inviteText } from '../Home.tsx';
import { BoardIcon, CamIcon, CamOffIcon, CaptionIcon, CaretIcon, ChatIcon, CloseIcon, GridIcon, InviteIcon, LeaveIcon, MicIcon, MicOffIcon, PeopleIcon, PollIcon, ReactIcon, QuestionIcon, RecordIcon, ShareIcon, SpeakerViewIcon } from '../icons.tsx';
import type { MeetingLink } from '../link.ts';
import type { SaverSetting } from '../load-guard.ts';
import {
  applyBlur, BLUR_TOO_SLOW, blurEvents, canPickSpeaker, canShareScreen, deviceErrorText, saverShareCapture, saverSharePublish, screenShareOptions, type Prefs,
} from '../media.ts';
import { Captions, CaptionSettings } from './Captions.tsx';
import { Chat } from './Chat.tsx';
import { Breakout, useCountdown } from './Breakout.tsx';
import { MeetingContext, useMeeting, useReactions } from './context.ts';
import { useDevices } from './devices.ts';
import { People } from './People.tsx';
import { Polls } from './Polls.tsx';
import { Questions } from './Questions.tsx';
import { Stage, type View } from './Stage.tsx';
import { useRecovery, type Wanted } from './useRecovery.ts';
import { useSaver } from './useSaver.ts';

interface Props {
  room: Room;
  link: MeetingLink;
  info: Extract<JoinResponse, { status: 'ok' }>;
  initialNotices: string[];
  prefs: Prefs;
  onPrefs: (change: Partial<Prefs>) => void;
  /** 记录当前开关，断线重进后照此恢复 */
  onDeviceState: (change: Partial<Wanted>) => void;
  deviceState: () => Wanted;
}

export function RoomView(props: Props) {
  return (
    <RoomContext.Provider value={props.room}>
      <RoomAudioRenderer />
      <Meeting {...props} />
    </RoomContext.Provider>
  );
}

type Panel = 'people' | 'chat' | 'questions' | 'polls' | 'breakout';
const PANEL_TITLE: Record<Panel, string> = { people: '参会者', chat: '聊天', questions: '提问', polls: '投票', breakout: '分组讨论' };

function Meeting({ room, link, info, initialNotices, prefs, onPrefs, onDeviceState, deviceState }: Props) {
  const [view, setView] = useState<View>('gallery');
  const [panel, setPanel] = useState<Panel | null>(null);
  const [menu, setMenu] = useState<'mic' | 'cam' | 'invite' | 'react' | 'record' | 'captions' | 'collab' | 'leave' | null>(null);
  const [askedBy, setAskedBy] = useState<string | null>(null);
  const reactions = useReactions(link);
  const [showOwnShare, setShowOwnShare] = useState(false);
  const { state: meeting, chat, connected } = useSyncExternalStore(link.subscribe, link.getSnapshot);
  const [notices, setNotices] = useState(() => initialNotices.map((text, id) => ({ id, text })));
  const [audioBlocked, setAudioBlocked] = useState(!room.canPlaybackAudio);
  const [busy, setBusy] = useState({ mic: false, cam: false, share: false });
  const state = useConnectionState(room);
  const { localParticipant: me, isMicrophoneEnabled: micOn, isCameraEnabled: camOn, isScreenShareEnabled: sharing } = useLocalParticipant();
  const participants = useParticipants();
  const remote = useRemoteParticipants();
  const sharer = remote.find((p) => p.isScreenShareEnabled);

  const notify = useCallback((text: string) => {
    const id = Date.now() + Math.random();
    setNotices((old) => [...old.slice(-2), { id, text }]);
  }, []);
  useEffect(() => {
    if (notices.length === 0) return;
    const timer = setTimeout(() => setNotices((old) => old.slice(1)), 6000);
    return () => clearTimeout(timer);
  }, [notices]);

  const send = useCallback(async (cmd: Command) => {
    try {
      await link.send(cmd);
      return true;
    } catch (error) {
      notify(errorText(error));
      return false;
    }
  }, [link, notify]);

  // 状态还没到时，先用入会时返回的权限
  const rights = meeting?.self ?? info.rights;
  const manager = isManager(meeting?.self.role ?? info.role);
  const handUp = !!meeting?.people.find((p) => p.identity === info.identity)?.handAt;
  const hands = useMemo(() => new Set(meeting?.people.filter((p) => p.handAt).map((p) => p.identity)), [meeting]);

  useEffect(() => link.onEvent((event) => {
    if (event.type === 'ask-unmute') setAskedBy(event.from);
    else if (event.type === 'notice') notify(event.text);
  }), [link]);

  // 未读：面板没打开时收到的别人的消息
  const [readId, setReadId] = useState(() => chat.at(-1)?.id ?? 0);
  const lastId = chat.at(-1)?.id ?? 0;
  useEffect(() => { if (panel === 'chat') setReadId(lastId); }, [panel, lastId]);
  const unread = chat.filter((m) => m.id > readId && m.from.identity !== info.identity).length;

  // 有人到等候室、有新投票时提醒一次
  const seenWaiting = useRef(new Set<string>());
  const seenPolls = useRef<Set<number> | null>(null);
  useEffect(() => {
    if (!meeting) return;
    for (const p of meeting.waiting) if (!seenWaiting.current.has(p.identity)) notify(`${p.name} 在等候室`);
    seenWaiting.current = new Set(meeting.waiting.map((p) => p.identity));
    const open = meeting.polls.filter((p) => p.open && p.mine.length === 0);
    if (!manager && open.some((p) => !seenPolls.current?.has(p.id))) setPanel('polls');
    seenPolls.current = new Set(meeting.polls.map((p) => p.id));
  }, [meeting]);

  // 开始录制或直播时，每个人都要知道；中途进来的人也会看到
  const recording = meeting?.program.recording ?? 'off';
  const live = meeting?.program.live ?? 'off';
  useEffect(() => { if (recording !== 'off') notify('本次会议正在录制'); }, [recording !== 'off']);
  useEffect(() => { if (live !== 'off') notify('本次会议正在直播，观众能看到画面、听到声音'); }, [live !== 'off']);
  const captions = meeting?.captions.status ?? 'off';
  useEffect(() => { if (captions !== 'off') notify('本次会议正在生成字幕和文字记录'); }, [captions !== 'off']);
  const unanswered = manager ? (meeting?.questions.filter((q) => q.answer === null).length ?? 0) : 0;
  const handsUp = meeting?.audience.filter((p) => p.handAt).length ?? 0;

  const run = useCallback(async (key: keyof typeof busy, label: string, action: () => Promise<unknown>) => {
    setBusy((old) => ({ ...old, [key]: true }));
    try {
      await action();
    } catch (error) {
      notify(deviceErrorText(error, label));
    } finally {
      setBusy((old) => ({ ...old, [key]: false }));
    }
  }, [notify]);

  // 区分“自己关的”和“被主持人关的”
  const acting = useRef({ mic: false, cam: false });

  const toggleMic = useCallback(() => {
    const on = !me.isMicrophoneEnabled;
    setAskedBy(null);
    if (on && !rights.speak) return Promise.resolve(notify('主持人已关闭自行发言，需要发言请举手'));
    return run('mic', '麦克风', async () => {
      acting.current.mic = true;
      try {
        await me.setMicrophoneEnabled(on);
        onDeviceState({ mic: on });
      } finally {
        acting.current.mic = false;
      }
    });
  }, [me, run, rights.speak]);

  useEffect(() => {
    const onMuted = ({ source }: TrackPublication) => {
      if (source === Track.Source.Microphone && !acting.current.mic) {
        onDeviceState({ mic: false });
        notify('主持人已将你静音');
      } else if (source === Track.Source.Camera && !acting.current.cam) {
        onDeviceState({ cam: false });
        notify('主持人已停止你的视频');
      }
    };
    me.on(ParticipantEvent.TrackMuted, onMuted);
    return () => { me.off(ParticipantEvent.TrackMuted, onMuted); };
  }, [me]);

  // 发言或共享权限变化时告诉本人
  const oldRights = useRef(rights);
  useEffect(() => {
    const old = oldRights.current;
    oldRights.current = rights;
    if (old.speak && !rights.speak) {
      onDeviceState({ mic: false });
      setAskedBy(null);
      notify('主持人已关闭自行发言，需要发言请举手');
    } else if (!old.speak && rights.speak) {
      notify('现在可以发言了，点“解除静音”开始');
    }
    if (old.share && !rights.share) notify('主持人已关闭参会者共享屏幕');
  }, [rights.speak, rights.share]);

  const saving = useSaver(room, prefs.saver, sharing, () => notify('电脑有些吃力，已开启省电模式：画面质量降低，优先保证声音。可在视频设置里更改'));
  const context = useMemo(() => ({ link, state: meeting, hands, reactions, saving, send }), [link, meeting, hands, reactions, saving, send]);
  const blur = prefs.blur && !saving;
  useEffect(() => {
    if (!saving) return;
    onDeviceState({ blur: false });
    const track = me.getTrackPublication(Track.Source.Camera)?.videoTrack as LocalVideoTrack | undefined;
    if (track?.getProcessor()) void applyBlur(track, false).catch(() => {});
  }, [saving, me]);

  const toggleCam = useCallback(() => run('cam', '摄像头', async () => {
    const on = !me.isCameraEnabled;
    acting.current.cam = true;
    const publication = await me.setCameraEnabled(on).finally(() => { acting.current.cam = false; });
    onDeviceState({ cam: on });
    const track = publication?.videoTrack as LocalVideoTrack | undefined;
    if (on && track) await applyBlur(track, blur).catch((e) => notify(errorText(e)));
  }), [me, run, blur]);

  useRecovery(room, deviceState, (kind) => onDeviceState({ [kind]: false }), notify);

  const toggleShare = () => run('share', '屏幕共享', async () => {
    try {
      await (saving ? me.setScreenShareEnabled(!sharing, saverShareCapture, saverSharePublish) : me.setScreenShareEnabled(!sharing, screenShareOptions));
    } catch (error) {
      // 在选择窗口点了取消，不算出错
      if (error instanceof Error && error.name === 'NotAllowedError') return;
      // 选好了窗口却没能发布，几乎都是正赶上网络中断
      if (room.state !== ConnectionState.Connected || /timed out|timeout|negotiation|publish/i.test(String(error))) {
        return notify('网络不稳，没能开始共享，请稍后再点一次');
      }
      throw error;
    }
  });

  const toggleBlur = async (blur: boolean) => {
    onPrefs({ blur });
    onDeviceState({ blur });
    const track = me.getTrackPublication(Track.Source.Camera)?.videoTrack as LocalVideoTrack | undefined;
    if (track) await applyBlur(track, blur).catch((e) => { onPrefs({ blur: false }); notify(errorText(e)); });
  };

  useEffect(() => {
    const onSlow = () => {
      onPrefs({ blur: false });
      onDeviceState({ blur: false });
      notify(BLUR_TOO_SLOW);
    };
    blurEvents.addEventListener('too-slow', onSlow);
    return () => blurEvents.removeEventListener('too-slow', onSlow);
  }, [onPrefs, notify]);

  const pickDevice = async (kind: MediaDeviceKind, id: string) => {
    try {
      await room.switchActiveDevice(kind, id);
      onPrefs(kind === 'audioinput' ? { micId: id } : kind === 'videoinput' ? { camId: id } : { speakerId: id });
    } catch (error) {
      notify(deviceErrorText(error, '设备'));
    }
  };

  useEffect(() => {
    const update = () => setAudioBlocked(!room.canPlaybackAudio);
    const onKey = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.repeat) return;
      if (event.code === 'KeyA') void toggleMic();
      else if (event.code === 'KeyV') void toggleCam();
      else return;
      event.preventDefault();
    };
    room.on(RoomEvent.AudioPlaybackStatusChanged, update);
    addEventListener('keydown', onKey);
    return () => {
      room.off(RoomEvent.AudioPlaybackStatusChanged, update);
      removeEventListener('keydown', onKey);
    };
  }, [room, toggleMic, toggleCam]);

  // 开会时不让屏幕自动熄灭；切到后台会失效，回来后重新申请
  useEffect(() => {
    let lock: WakeLockSentinel | undefined;
    const acquire = () => {
      if (document.visibilityState === 'visible') navigator.wakeLock?.request('screen').then((l) => { lock = l; }, () => {});
    };
    acquire();
    document.addEventListener('visibilitychange', acquire);
    return () => {
      document.removeEventListener('visibilitychange', acquire);
      void lock?.release();
    };
  }, []);

  // 成功后由 MeetingPage 收到“会议已结束”并退出，这里只管失败的情况
  const [ending, setEnding] = useState(false);
  const endForAll = async () => {
    setEnding(true);
    try {
      await link.send({ type: 'end' }, 5000);
    } catch {
      // 会议连接随会议一起断开，说明已经结束
      if (link.closeCode === CLOSE.ended) return;
      try {
        await api.endMeeting(info.meetingId!, AbortSignal.timeout(8000));
      } catch (error) {
        setEnding(false);
        notify(`没能结束会议，请再点一次（${error instanceof RequestError ? error.message : '服务器没有回应'}）`);
      }
    }
  };
  const toggleMenu = (name: NonNullable<typeof menu>) => setMenu((old) => (old === name ? null : name));

  const togglePanel = (name: Panel) => setPanel((old) => (old === name ? null : name));
  const waitingCount = (meeting?.waiting.length ?? 0) + handsUp;
  const invite = inviteText({ title: info.title, number: info.number, passcode: info.passcode ?? '' });

  return (
    <MeetingContext.Provider value={context}>
    <div className="room" data-testid="room">
      <header className="room-bar">
        <strong>{info.title}</strong>
        <span className="num muted">{formatMeetingNumber(info.number)}</span>
        {(state !== ConnectionState.Connected || (meeting && !connected)) && <span className="reconnecting" role="status">网络不稳，正在重连…</span>}
        {recording !== 'off' && <span className="on-air">● {recording === 'on' ? '录制中' : meeting?.breakout ? '录制等待主会场有人' : '正在启动录制…'}</span>}
        {live !== 'off' && <span className="on-air">● {live === 'on' ? `直播中，${meeting!.program.viewers} 人观看` : '正在启动直播…'}</span>}
        {captions !== 'off' && <span className="on-air">● {captions === 'on' ? '文字记录中' : '正在启动字幕…'}</span>}
        {!!meeting?.breakout && <BreakoutStatus />}
        {meeting?.settings.locked && <span className="muted">已锁定</span>}
        <span className="room-bar-actions">
          {info.passcode && (
            <span className="split">
              <button aria-expanded={menu === 'invite'} onClick={() => toggleMenu('invite')}><InviteIcon />邀请</button>
              {menu === 'invite' && (
                <div className="menu below">
                  <pre>{invite}</pre>
                  <CopyButton text={invite} label="复制邀请" />
                </div>
              )}
            </span>
          )}
          <button onClick={() => setView(view === 'gallery' ? 'speaker' : 'gallery')}>{view === 'gallery' ? <SpeakerViewIcon /> : <GridIcon />}{view === 'gallery' ? '演讲者视图' : '画廊视图'}</button>
        </span>
      </header>

      {sharing && (
        <div className="banner">你正在共享屏幕 <button onClick={() => setShowOwnShare(!showOwnShare)}>{showOwnShare ? '隐藏画面' : '查看画面和批注'}</button><button className="danger" onClick={toggleShare}>停止共享</button></div>
      )}
      {audioBlocked && (
        <div className="banner">浏览器拦住了会议声音 <button className="primary" onClick={() => void room.startAudio()}>播放声音</button></div>
      )}

      {askedBy && !micOn && (
        <div className="banner" role="alert">{askedBy}请你发言
          <button className="primary" onClick={toggleMic}>解除静音</button><button onClick={() => setAskedBy(null)}>先不了</button>
        </div>
      )}

      <div className="room-body">
        <div className="stage-area">
          <Stage view={view} showOwnShare={sharing && showOwnShare} />
          {captions !== 'off' && prefs.captions && <Captions />}
        </div>
        {panel && (
          <aside className="side" aria-label={PANEL_TITLE[panel]}>
            <h2>{PANEL_TITLE[panel]}{panel === 'people' && `（${participants.length}）`}<button className="icon" aria-label={`关闭${PANEL_TITLE[panel]}`} onClick={() => setPanel(null)}><CloseIcon /></button></h2>
            {panel === 'people' && <People />}
            {panel === 'chat' && <Chat messages={chat} />}
            {panel === 'questions' && <Questions />}
            {panel === 'polls' && <Polls />}
            {panel === 'breakout' && <Breakout />}
          </aside>
        )}
      </div>

      <div className="toasts" role="status">{notices.map((n) => <div key={n.id} className="toast">{n.text}</div>)}</div>

      {menu && <div className="menu-backdrop" onClick={() => setMenu(null)} />}
      <footer className="controls">
        <div className="split">
          <button className={micOn ? '' : 'off'} aria-pressed={micOn} disabled={busy.mic} onClick={toggleMic} title="Alt+A">{micOn ? <MicIcon /> : <MicOffIcon />}<span>{micOn ? '静音' : '解除静音'}</span></button>
          <button className="caret" aria-label="声音设置" aria-expanded={menu === 'mic'} onClick={() => toggleMenu('mic')}><CaretIcon /></button>
          {menu === 'mic' && (
            <div className="menu">
              <DeviceList title="麦克风" kind="audioinput" room={room} onPick={pickDevice} />
              {canPickSpeaker() && <DeviceList title="扬声器" kind="audiooutput" room={room} onPick={pickDevice} />}
            </div>
          )}
        </div>
        <div className="split">
          <button className={camOn ? '' : 'off'} aria-pressed={camOn} disabled={busy.cam} onClick={toggleCam} title="Alt+V">{camOn ? <CamIcon /> : <CamOffIcon />}<span>{camOn ? '停止视频' : '开启视频'}</span></button>
          <button className="caret" aria-label="视频设置" aria-expanded={menu === 'cam'} onClick={() => toggleMenu('cam')}><CaretIcon /></button>
          {menu === 'cam' && (
            <div className="menu">
              <DeviceList title="摄像头" kind="videoinput" room={room} onPick={pickDevice} />
              <label className="check"><input type="checkbox" checked={blur} disabled={saving} onChange={(e) => void toggleBlur(e.target.checked)} />虚化背景{saving && '（省电模式下不可用）'}</label>
              <label>省电模式{saving && '（现在开着）'}
                <select value={prefs.saver} onChange={(e) => onPrefs({ saver: e.target.value as SaverSetting })}>
                  <option value="auto">自动，电脑吃力时开启</option>
                  <option value="on">始终开启</option>
                  <option value="off">不使用</option>
                </select>
              </label>
            </div>
          )}
        </div>
        {canShareScreen() && (
          <button className={sharing ? 'active' : ''} disabled={busy.share || (!sharing && (!!sharer || !rights.share))} title={sharer ? `${sharer.name}正在共享` : rights.share ? undefined : '主持人已关闭参会者共享屏幕'} onClick={toggleShare}><ShareIcon /><span>{sharing ? '停止共享' : '共享屏幕'}</span></button>
        )}
        <button className={panel === 'people' ? 'active' : ''} aria-expanded={panel === 'people'} onClick={() => togglePanel('people')}><PeopleIcon /><span>参会者 {participants.length}</span>{waitingCount > 0 && <b className="count" aria-label={`${waitingCount} 人等你处理`}>{waitingCount}</b>}</button>
        <button className={panel === 'chat' ? 'active' : ''} aria-expanded={panel === 'chat'} onClick={() => togglePanel('chat')}><ChatIcon /><span>聊天</span>{unread > 0 && <b className="count" aria-label={`${unread} 条未读`}>{unread > 99 ? '99+' : unread}</b>}</button>
        <div className="split">
          <button className={handUp ? 'active' : ''} aria-expanded={menu === 'react'} onClick={() => toggleMenu('react')}><ReactIcon /><span>{handUp ? '已举手' : '回应'}</span></button>
          {menu === 'react' && (
            <div className="menu">
              <div className="row reactions">
                {REACTIONS.map((emoji) => <button key={emoji} aria-label={`回应 ${emoji}`} onClick={() => { setMenu(null); void send({ type: 'react', emoji }); }}>{emoji}</button>)}
              </div>
              <button onClick={() => { setMenu(null); void send({ type: 'hand', up: !handUp }); }}>{handUp ? '放下手' : '✋ 举手'}</button>
            </div>
          )}
        </div>
        {(live !== 'off' || !!meeting?.questions.length) && (
          <button className={panel === 'questions' ? 'active' : ''} aria-expanded={panel === 'questions'} onClick={() => togglePanel('questions')}><QuestionIcon /><span>提问</span>{unanswered > 0 && <b className="count" aria-label={`${unanswered} 个问题待回答`}>{unanswered}</b>}</button>
        )}
        <button className={panel === 'polls' ? 'active' : ''} aria-expanded={panel === 'polls'} onClick={() => togglePanel('polls')}><PollIcon /><span>投票</span></button>
        {manager && meeting && (
          <div className="split">
            <button className={meeting.boardOpen || meeting.breakout ? 'active' : ''} aria-expanded={menu === 'collab'} onClick={() => toggleMenu('collab')}><BoardIcon /><span>协作</span></button>
            {menu === 'collab' && (
              <div className="menu">
                <button onClick={() => { setMenu(null); void send({ type: 'board-open', open: !meeting.boardOpen }); }}>{meeting.boardOpen ? '关闭白板' : '打开白板'}</button>
                <button onClick={() => { setMenu(null); setPanel('breakout'); }}>分组讨论</button>
              </div>
            )}
          </div>
        )}
        {meeting?.captions.available && (manager || captions !== 'off') && (
          <div className="split">
            <button className={captions !== 'off' && prefs.captions ? 'active' : ''} aria-expanded={manager ? menu === 'captions' : undefined}
              onClick={() => (manager ? toggleMenu('captions') : onPrefs({ captions: !prefs.captions }))}><CaptionIcon /><span>{manager ? '字幕' : prefs.captions ? '隐藏字幕' : '显示字幕'}</span></button>
            {menu === 'captions' && <div className="menu right"><CaptionSettings show={prefs.captions} onShow={(on) => onPrefs({ captions: on })} onDone={() => setMenu(null)} /></div>}
          </div>
        )}
        {manager && meeting && (
          <div className="split">
            <button className={recording !== 'off' || live !== 'off' ? 'active' : ''} aria-expanded={menu === 'record'} onClick={() => toggleMenu('record')}><RecordIcon /><span>录制与直播</span></button>
            {menu === 'record' && (
              <div className="menu right">
                <button onClick={() => { setMenu(null); void send({ type: 'record', on: recording === 'off' }); }}>{recording === 'off' ? '开始录制' : '停止录制'}</button>
                <button onClick={() => { setMenu(live === 'off' ? 'record' : null); void send({ type: 'live', on: live === 'off' }); }}>{live === 'off' ? '开始直播' : '停止直播'}</button>
                <p className="muted">观众从下面的链接观看，不能进入会议，也不占参会名额。画面会晚十几秒。</p>
                <pre>{watchLink(info.number, meeting.watchPasscode ?? '')}</pre>
                <CopyButton text={`观看直播：${info.title}\n${watchLink(info.number, meeting.watchPasscode ?? '')}`} label="复制观看链接" />
              </div>
            )}
          </div>
        )}
        <div className="split">
          <button className="leave" aria-expanded={menu === 'leave'} onClick={() => (info.role === 'host' ? toggleMenu('leave') : void room.disconnect())}><LeaveIcon /><span>{info.role === 'host' ? '结束' : '离开'}</span></button>
          {menu === 'leave' && (
            <div className="menu right">
              <button className="danger" disabled={ending} onClick={endForAll}>{ending ? '正在结束…' : '结束全部会议'}</button>
              <button onClick={() => void room.disconnect()}>只有我离开</button>
            </div>
          )}
        </div>
      </footer>
    </div>
    </MeetingContext.Provider>
  );
}

/** 分组期间显示自己在哪、还剩多久，以及回主会场的按钮 */
function BreakoutStatus() {
  const { state, send } = useMeeting();
  const { names, endsAt } = state!.breakout!;
  const { room, identity } = state!.self;
  const left = useCountdown(endsAt);
  return (
    <span className="breakout-status">
      {room ? names[room - 1] : '主会场，分组讨论中'}{left && <span className="num"> · 剩余 {left}</span>}
      {room > 0 && <button onClick={() => send({ type: 'breakout-move', identity, room: 0 })}>回主会场</button>}
    </span>
  );
}

function DeviceList({ title, kind, room, onPick }: { title: string; kind: MediaDeviceKind; room: Room; onPick: (kind: MediaDeviceKind, id: string) => Promise<void> }) {
  const devices = useDevices(kind);
  const [active, setActive] = useState(() => room.getActiveDevice(kind));
  const current = devices.some((d) => d.deviceId === active) ? active : devices[0]?.deviceId;
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  return (
    <fieldset>
      <legend>{title}</legend>
      {devices.length === 0 && <span className="muted">没有找到设备</span>}
      {devices.map((d, i) => (
        <label key={d.deviceId} className="check">
          <input type="radio" name={kind} checked={d.deviceId === current} onChange={() => onPick(kind, d.deviceId).then(() => { if (mounted.current) setActive(room.getActiveDevice(kind)); })} />
          {d.label || `${title} ${i + 1}`}
        </label>
      ))}
    </fieldset>
  );
}
