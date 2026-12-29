import {
  ParticipantEvent, RoomEvent, Track, VideoPresets, VideoQuality,
  type LocalTrackPublication, type LocalVideoTrack, type RemoteTrack, type RemoteTrackPublication, type Room,
} from 'livekit-client';
import { useEffect, useRef, useState } from 'react';
import { createLoadGuard, isWeakHardware, shouldSave, type SaverSetting } from '../load-guard.ts';

/** 摄像头的两档：平时省电，以及同时在共享屏幕时 */
const CAMERA = {
  saving: { height: 360, maxFramerate: 15, maxBitrate: 350_000 },
  sharing: { height: 180, maxFramerate: 10, maxBitrate: 120_000 },
};
const SAMPLE_EVERY = 3000;
/** 量停顿用的节拍，也是测量误差：停顿 550 毫秒会测成 450–550 */
const TICK = 100;

export const weakHardware = isWeakHardware(navigator);
/** 这次打开页面以来发现过电脑吃力；换组、重连后仍然有效 */
let strained = false;
export const isSaving = (setting: SaverSetting) => shouldSave(setting, weakHardware, strained);

/** 只发一路低清画面。改的是编码参数，不用重新打开摄像头 */
async function lowerCamera(track: LocalVideoTrack, level: keyof typeof CAMERA): Promise<void> {
  await track.prioritizePerformance();
  const { sender } = track;
  if (!sender) return;
  const { height, maxFramerate, maxBitrate } = CAMERA[level];
  const params = sender.getParameters();
  params.encodings = params.encodings.map((e, i) => (i === 0
    ? { ...e, scaleResolutionDownBy: Math.max(1, (track.mediaStreamTrack.getSettings().height ?? 720) / height), maxFramerate, maxBitrate }
    : { ...e, active: false }));
  await sender.setParameters(params);
}

/** 省电模式：电脑吃力时降低收发的画质，优先保证声音和页面能操作。返回现在是否开着 */
export function useSaver(room: Room, setting: SaverSetting, sharing: boolean, onStrained: () => void): boolean {
  const [saving, setSaving] = useState(() => isSaving(setting));
  const latest = useRef(onStrained);
  latest.current = onStrained;
  const me = room.localParticipant;
  const camera = () => me.getTrackPublication(Track.Source.Camera)?.videoTrack as LocalVideoTrack | undefined;

  useEffect(() => setSaving(isSaving(setting)), [setting]);

  // 自动：持续吃力才开启
  useEffect(() => {
    if (saving || setting !== 'auto') return;
    const guard = createLoadGuard();
    let last = performance.now();
    let lag = 0;
    const ticker = setInterval(() => {
      const now = performance.now();
      lag = Math.max(lag, now - last - TICK);
      last = now;
    }, TICK);
    const sampler = setInterval(async () => {
      const lagMs = lag;
      lag = 0;
      // 页面在后台时浏览器会放慢定时器，不代表电脑吃力
      if (document.hidden) return guard.reset();
      const stats = await camera()?.getSenderStats().catch(() => []);
      const cpuLimited = !!stats?.some((s) => s.qualityLimitationReason === 'cpu');
      if (!guard.push({ cpuLimited, lagMs }) || strained) return;
      strained = true;
      setSaving(true);
      latest.current();
    }, SAMPLE_EVERY);
    return () => {
      clearInterval(ticker);
      clearInterval(sampler);
    };
  }, [room, saving, setting]);

  // 自己的摄像头；重连、关了再开都会重新发布，要重新设置
  const wasSaving = useRef(false);
  useEffect(() => {
    if (!saving) {
      // 从省电恢复：编码参数没法改回多档，重新发布一次
      const track = wasSaving.current ? camera() : undefined;
      wasSaving.current = false;
      if (track) void me.unpublishTrack(track).then(() =>
        me.setCameraEnabled(true, { resolution: VideoPresets.h720.resolution }, { simulcast: true })).catch(() => {});
      return;
    }
    wasSaving.current = true;
    const level = sharing ? 'sharing' : 'saving';
    const lower = (track: LocalVideoTrack | undefined) => { if (track) void lowerCamera(track, level).catch(() => {}); };
    lower(camera());
    const onPublished = (publication: LocalTrackPublication) => {
      if (publication.source === Track.Source.Camera) lower(publication.videoTrack as LocalVideoTrack);
    };
    me.on(ParticipantEvent.LocalTrackPublished, onPublished);
    return () => { me.off(ParticipantEvent.LocalTrackPublished, onPublished); };
  }, [room, saving, sharing]);

  // 别人的摄像头也降一档；共享的屏幕保持清晰
  useEffect(() => {
    const quality = saving ? VideoQuality.MEDIUM : VideoQuality.HIGH;
    const apply = (publication: RemoteTrackPublication) => {
      if (publication.source === Track.Source.Camera) publication.setVideoQuality(quality);
    };
    for (const p of room.remoteParticipants.values()) for (const publication of p.trackPublications.values()) apply(publication);
    if (!saving) return;
    const onSubscribed = (_: RemoteTrack, publication: RemoteTrackPublication) => apply(publication);
    room.on(RoomEvent.TrackSubscribed, onSubscribed);
    return () => { room.off(RoomEvent.TrackSubscribed, onSubscribed); };
  }, [room, saving]);

  return saving;
}
