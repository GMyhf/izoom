import { RoomEvent, Track, type LocalTrack, type LocalVideoTrack, type Room } from 'livekit-client';
import { useEffect, useRef } from 'react';
import { errorText } from '../api.ts';
import { applyBlur, deviceErrorText } from '../media.ts';

export interface Wanted { mic: boolean; cam: boolean; blur: boolean }

const RETRY_AFTER = [1500, 2500, 5000];

/**
 * 网络断得久时，LiveKit 会整个重新连接，并重新打开摄像头和麦克风；打开失败它只是丢掉，既不重试也不提示。
 * 这里在重连后核对一遍：该开的没开就再试几次，还不行就告诉本人。
 */
export function useRecovery(room: Room, wanted: () => Wanted, onLost: (kind: 'mic' | 'cam') => void, notify: (text: string) => void) {
  const latest = useRef({ wanted, onLost, notify });
  latest.current = { wanted, onLost, notify };

  useEffect(() => {
    const me = room.localParticipant;
    let stale = false;
    let round = 0;
    let wasSharing = false;
    /** 断线前在用的轨道。没能重新发布的会一直占着设备、摄像头灯也不灭，要自己关掉 */
    const before = { mic: new Set<LocalTrack>(), cam: new Set<LocalTrack>() };
    const publishedTrack = (kind: 'mic' | 'cam') =>
      me.getTrackPublication(kind === 'mic' ? Track.Source.Microphone : Track.Source.Camera)?.track;
    const release = (kind: 'mic' | 'cam') => {
      const inUse = publishedTrack(kind);
      for (const track of before[kind]) if (track !== inUse) track.stop();
      before[kind].clear();
    };
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const restore = async (kind: 'mic' | 'cam', current: number) => {
      const isOn = () => (kind === 'mic' ? me.isMicrophoneEnabled : me.isCameraEnabled);
      let error: unknown;
      for (const delay of RETRY_AFTER) {
        await sleep(delay);
        // 又断了一次，或者本人自己关掉了
        if (stale || current !== round || !latest.current.wanted()[kind]) return;
        if (isOn()) return release(kind);
        try {
          release(kind);
          const publication = await (kind === 'mic' ? me.setMicrophoneEnabled(true) : me.setCameraEnabled(true));
          if (kind === 'cam' && latest.current.wanted().blur && publication?.videoTrack) {
            await applyBlur(publication.videoTrack as LocalVideoTrack, true).catch((e) => latest.current.notify(errorText(e)));
          }
          if (isOn()) return;
        } catch (e) {
          error = e;
        }
      }
      if (stale || current !== round || isOn()) return;
      const label = kind === 'mic' ? '麦克风' : '摄像头';
      release(kind);
      latest.current.onLost(kind);
      latest.current.notify(`断线重连后${label}没有恢复${error ? `（${deviceErrorText(error, label)}）` : ''}，请重新打开`);
    };

    const onReconnecting = () => {
      round++;
      for (const kind of ['mic', 'cam'] as const) {
        const track = publishedTrack(kind);
        if (track) before[kind].add(track);
      }
      wasSharing ||= !!me.getTrackPublication(Track.Source.ScreenShare)?.track;
    };
    const onReconnected = () => {
      const current = ++round;
      void restore('mic', current);
      void restore('cam', current);
      const shared = wasSharing;
      wasSharing = false;
      if (!shared) return;
      void sleep(3000).then(() => {
        // 共享要本人重新选窗口，没法自动恢复
        if (!stale && current === round && !me.isScreenShareEnabled) latest.current.notify('网络中断，共享已经停止，请重新点“共享屏幕”');
      });
    };
    room.on(RoomEvent.Reconnecting, onReconnecting).on(RoomEvent.SignalReconnecting, onReconnecting).on(RoomEvent.Reconnected, onReconnected);
    return () => {
      stale = true;
      room.off(RoomEvent.Reconnecting, onReconnecting).off(RoomEvent.SignalReconnecting, onReconnecting).off(RoomEvent.Reconnected, onReconnected);
    };
  }, [room]);
}
