import { createLocalAudioTrack, createLocalVideoTrack, VideoPresets, type LocalAudioTrack, type LocalVideoTrack } from 'livekit-client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { LIMITS } from '@izoom/shared';
import { errorText } from '../api.ts';
import { CamIcon, CamOffIcon, MicIcon, MicOffIcon } from '../icons.tsx';
import { applyBlur, BLUR_TOO_SLOW, blurEvents, canPickSpeaker, deviceErrorText, type Prefs } from '../media.ts';
import { useDevices, useMicLevel } from './devices.ts';
import { isSaving } from './useSaver.ts';

interface Props {
  title: string;
  prefs: Prefs;
  onPrefs: (change: Partial<Prefs>) => void;
  passcode: string;
  onPasscode: (value: string) => void;
  busy: boolean;
  error?: string;
  onJoin: () => void;
  onBack: () => void;
}

/** 打开一个预览轨道；条件变化或离开页面时关闭 */
function usePreview<T extends LocalAudioTrack | LocalVideoTrack>(on: boolean, key: string | undefined, open: () => Promise<T>, label: string) {
  const [track, setTrack] = useState<T>();
  const [error, setError] = useState('');
  useEffect(() => {
    setError('');
    if (!on || !navigator.mediaDevices) return;
    let stale = false;
    let opened: T | undefined;
    open().then((t) => {
      if (stale) return t.stop();
      opened = t;
      setTrack(() => t);
    }, (e) => { if (!stale) setError(deviceErrorText(e, label)); });
    return () => {
      stale = true;
      opened?.stop();
      setTrack(undefined);
    };
  }, [on, key]);
  return { track, error };
}

export function Prejoin({ title, prefs, onPrefs, passcode, onPasscode, busy, error, onJoin, onBack }: Props) {
  const saving = isSaving(prefs.saver);
  const blur = prefs.blur && !saving;
  // 入会时先关掉预览，把设备让给会议
  const cam = usePreview(prefs.cam && !busy, prefs.camId, () =>
    createLocalVideoTrack({ deviceId: prefs.camId, resolution: (saving ? VideoPresets.h360 : VideoPresets.h720).resolution }), '摄像头');
  const mic = usePreview(prefs.mic && !busy, prefs.micId, () => createLocalAudioTrack({ deviceId: prefs.micId }), '麦克风');
  const level = useMicLevel(mic.track?.mediaStreamTrack);
  const cams = useDevices('videoinput', cam.track);
  const mics = useDevices('audioinput', mic.track);
  const speakers = useDevices('audiooutput', mic.track);
  const [blurError, setBlurError] = useState('');
  const [blurBusy, setBlurBusy] = useState(false);
  const video = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const [track, element] = [cam.track, video.current];
    if (!track || !element) return;
    track.attach(element);
    return () => { track.detach(element); };
  }, [cam.track]);

  useEffect(() => {
    if (blur) setBlurError('');
    if (!cam.track) return;
    let stale = false;
    setBlurBusy(blur);
    applyBlur(cam.track, blur)
      .catch((e) => {
        if (stale) return;
        setBlurError(errorText(e));
        onPrefs({ blur: false });
      })
      .finally(() => { if (!stale) setBlurBusy(false); });
    return () => { stale = true; };
  }, [cam.track, blur]);
  useEffect(() => {
    const onSlow = () => { setBlurError(BLUR_TOO_SLOW); onPrefs({ blur: false }); };
    blurEvents.addEventListener('too-slow', onSlow);
    return () => blurEvents.removeEventListener('too-slow', onSlow);
  }, [onPrefs]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    onJoin();
  };
  const secure = !!navigator.mediaDevices;

  return (
    <form className="prejoin" onSubmit={submit}>
      <div className="preview">
        <video ref={video} className="mirror" autoPlay playsInline muted hidden={!cam.track} />
        {!cam.track && <span className="muted">{cam.error || (prefs.cam ? '正在打开摄像头…' : '摄像头已关闭')}</span>}
        <div className="preview-controls">
          <button type="button" className={prefs.mic ? 'round' : 'round off'} aria-pressed={prefs.mic} aria-label="麦克风" onClick={() => onPrefs({ mic: !prefs.mic })}>
            {prefs.mic ? <MicIcon /> : <MicOffIcon />}
          </button>
          <button type="button" className={prefs.cam ? 'round' : 'round off'} aria-pressed={prefs.cam} aria-label="摄像头" onClick={() => onPrefs({ cam: !prefs.cam })}>
            {prefs.cam ? <CamIcon /> : <CamOffIcon />}
          </button>
        </div>
      </div>
      <div className="prejoin-fields">
        <h1>{title}</h1>
        {!secure && <p className="error" role="alert">当前地址不是 HTTPS，浏览器不允许使用摄像头和麦克风。</p>}
        <label>你的名字<input required autoFocus={!prefs.name} maxLength={LIMITS.name} value={prefs.name} onChange={(e) => onPrefs({ name: e.target.value })} /></label>
        <label>会议密码<input value={passcode} onChange={(e) => onPasscode(e.target.value.trim())} inputMode="numeric" autoComplete="off" placeholder="主持人可不填" /></label>
        <DeviceSelect label="麦克风" devices={mics} value={prefs.micId} onChange={(micId) => onPrefs({ micId })} />
        {prefs.mic && <div className="meter" role="img" aria-label="麦克风音量"><span style={{ transform: `scaleX(${level})` }} /></div>}
        {mic.error && <p className="error">{mic.error}</p>}
        <DeviceSelect label="摄像头" devices={cams} value={prefs.camId} onChange={(camId) => onPrefs({ camId })} />
        {canPickSpeaker() && <DeviceSelect label="扬声器" devices={speakers} value={prefs.speakerId} onChange={(speakerId) => onPrefs({ speakerId })} />}
        <label className="check"><input type="checkbox" checked={blur} disabled={saving} onChange={(e) => onPrefs({ blur: e.target.checked })} />虚化背景{saving && '（省电模式下不可用）'}</label>
        {blurBusy && <p className="muted" role="status">正在准备背景虚化，第一次要下载约 3 MB…</p>}
        {blurError && <p className="error" role="alert">{blurError}</p>}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row">
          <button className="primary" disabled={busy || !prefs.name.trim()}>{busy ? '正在加入…' : '加入会议'}</button>
          <button type="button" onClick={onBack}>返回</button>
        </div>
      </div>
    </form>
  );
}

function DeviceSelect({ label, devices, value, onChange }: { label: string; devices: MediaDeviceInfo[]; value?: string; onChange: (id: string) => void }) {
  if (devices.length === 0) return null;
  const selected = devices.some((d) => d.deviceId === value) ? value : devices[0].deviceId;
  return (
    <label>{label}
      <select value={selected} onChange={(e) => onChange(e.target.value)}>
        {devices.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `${label} ${i + 1}`}</option>)}
      </select>
    </label>
  );
}
