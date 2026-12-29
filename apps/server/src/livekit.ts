import {
  AccessToken, AudioCodec, EgressClient, EgressStatus, EncodingOptions, RoomServiceClient, SegmentedFileOutput, TrackSource, VideoCodec,
  WebhookReceiver, type WebhookEvent,
} from 'livekit-server-sdk';
import type { PublishRights } from '@izoom/shared';
import type { Config } from './config.ts';

export const SEGMENT_SECONDS = 2;

/** 后端用到的 LiveKit 能力；测试里换成假实现 */
export interface Media {
  ensureRoom(room: string): Promise<void>;
  closeRoom(room: string): Promise<void>;
  /** 房间里是否还有人；房间不存在返回 false */
  isActive(room: string): Promise<boolean>;
  token(room: string, identity: string, name: string, rights: PublishRights): Promise<string>;
  /** 字幕进程的令牌：隐身、只能听，也不算有人在场 */
  listenerToken(room: string): Promise<string>;
  /** 更新在场者的发布权限；收回权限时 LiveKit 会停掉对应的音视频。人不在房间里则忽略 */
  setRights(room: string, identity: string, rights: PublishRights): Promise<void>;
  /** 静音指定来源；identities 不给表示房间里所有人，except 里的人除外 */
  mute(room: string, source: 'microphone' | 'camera', target: { identity: string } | { except: Set<string> }): Promise<void>;
  remove(room: string, identity: string): Promise<void>;
  /** 开始合成画面；key 让合成页能接入会议消息。切片写到录制容器的 /out/<runId>/；返回 egress 编号 */
  startEgress(room: string, runId: string, key: string): Promise<string>;
  egressState(egressId: string): Promise<{ running: boolean; error?: string }>;
  stopEgress(egressId: string): Promise<void>;
  /** 停掉这个房间里正在运行的所有合成 */
  stopRoomEgress(room: string): Promise<void>;
  parseWebhook(body: string, authorization: string | undefined): Promise<WebhookEvent>;
}

const sourcesOf = ({ speak, share }: PublishRights): TrackSource[] => [
  TrackSource.CAMERA,
  ...(speak ? [TrackSource.MICROPHONE] : []),
  ...(share ? [TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO] : []),
];

/** 对方刚好离开是正常情况，不算错误 */
async function ignoreMissing(action: Promise<unknown>): Promise<void> {
  try {
    await action;
  } catch (error) {
    if ((error as { code?: string }).code !== 'not_found') throw error;
  }
}

export function createMedia(config: Config): Media {
  const rooms = new RoomServiceClient(config.livekitUrl, config.livekitKey, config.livekitSecret);
  const receiver = new WebhookReceiver(config.livekitKey, config.livekitSecret);
  const egress = new EgressClient(config.livekitUrl, config.livekitKey, config.livekitSecret);
  const stopEgress = async (egressId: string) => {
    try {
      await egress.stopEgress(egressId);
    } catch (error) {
      // 已经结束或正在结束
      if (!['not_found', 'failed_precondition'].includes((error as { code?: string }).code ?? '')) throw error;
    }
  };
  return {
    async ensureRoom(room) {
      // 对已存在的房间是幂等的。人数由后端判断，能说清原因；这里只兜底，
      // 多留几个位子，因为刚掉线的人会在 LiveKit 里多占一会儿
      await rooms.createRoom({ name: room, emptyTimeout: 300, departureTimeout: 60, maxParticipants: config.maxParticipants + 10 });
    },
    async closeRoom(room) {
      if ((await rooms.listRooms([room])).length > 0) await rooms.deleteRoom(room);
    },
    async isActive(room) {
      return (await rooms.listRooms([room])).length > 0;
    },
    async token(room, identity, name, rights) {
      // 有效期只管首次连接；连上之后由 LiveKit 自动续期
      const token = new AccessToken(config.livekitKey, config.livekitSecret, {
        identity, name, ttl: '10m',
      });
      token.addGrant({
        room, roomJoin: true, canSubscribe: true, canPublish: true, canPublishData: false,
        canUpdateOwnMetadata: false,
        canPublishSources: sourcesOf(rights),
      });
      return token.toJwt();
    },
    async listenerToken(room) {
      const token = new AccessToken(config.livekitKey, config.livekitSecret, { identity: 'captioner', ttl: '10m' });
      token.addGrant({ room, roomJoin: true, canSubscribe: true, canPublish: false, canPublishData: false, hidden: true, agent: true });
      return token.toJwt();
    },
    setRights: (room, identity, rights) => ignoreMissing(rooms.updateParticipant(room, identity, {
      permission: { canSubscribe: true, canPublish: true, canPublishData: false, canUpdateMetadata: false, canPublishSources: sourcesOf(rights) },
    })),
    async mute(room, source, target) {
      const wanted = source === 'microphone' ? TrackSource.MICROPHONE : TrackSource.CAMERA;
      const present = await rooms.listParticipants(room);
      await Promise.all(present
        .filter((p) => ('identity' in target ? p.identity === target.identity : !target.except.has(p.identity)))
        .flatMap((p) => p.tracks
          .filter((t) => t.source === wanted && !t.muted)
          .map((t) => ignoreMissing(rooms.mutePublishedTrack(room, p.identity, t.sid, true)))));
    },
    remove: (room, identity) => ignoreMissing(rooms.removeParticipant(room, identity)),
    async startEgress(room, runId, key) {
      const info = await egress.startRoomCompositeEgress(room, {
        segments: new SegmentedFileOutput({
          filenamePrefix: `/out/${runId}/seg`, playlistName: 'index.m3u8', livePlaylistName: 'live.m3u8', segmentDuration: SEGMENT_SECONDS,
        }),
      }, {
        customBaseUrl: `${config.recorderUrl}?key=${key}`,
        encodingOptions: new EncodingOptions({
          width: 1280, height: 720, framerate: 30, videoCodec: VideoCodec.H264_MAIN, videoBitrate: 2000,
          audioCodec: AudioCodec.AAC, audioBitrate: 96, audioFrequency: 48000, keyFrameInterval: SEGMENT_SECONDS,
        }),
      });
      return info.egressId;
    },
    async egressState(egressId) {
      const [info] = await egress.listEgress({ egressId }).catch((error: { code?: string }) => {
        if (error.code !== 'not_found') throw error;
        return [];
      });
      // 登记存在 Redis 里，它重启就没了，但合成可能还在跑、占着名额：让它停下，由调用方另起一次
      if (!info) await stopEgress(egressId);
      const running = !!info && [EgressStatus.EGRESS_STARTING, EgressStatus.EGRESS_ACTIVE, EgressStatus.EGRESS_ENDING].includes(info.status);
      return { running, error: info?.error || undefined };
    },
    stopEgress,
    async stopRoomEgress(room) {
      const running = await egress.listEgress({ roomName: room, active: true });
      await Promise.all(running.map((info) => stopEgress(info.egressId)));
    },
    parseWebhook: (body, authorization) => receiver.receive(body, authorization),
  };
}
