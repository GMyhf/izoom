/** 前后端共用的类型与校验规则 */

import type { PublishRights, Role } from './permissions.ts';

export * from './messages.ts';
export * from './permissions.ts';

export type MeetingStatus = 'idle' | 'live' | 'ended';

/** 系统是否正常，显示在主持人首页 */
export interface SystemStatus {
  problems: string[];
  /** 最近一次数据库备份 */
  backupAt: number | null;
}

export interface User {
  id: string;
  username: string;
  displayName: string;
}

export interface Meeting {
  id: string;
  /** 9 位会议号 */
  number: string;
  title: string;
  passcode: string;
  /** 预约开始时间（毫秒）；即时会议为 null */
  scheduledAt: number | null;
  durationMin: number;
  /** 是否允许主持人到场前入会 */
  joinBeforeHost: boolean;
  waitingRoom: boolean;
  status: MeetingStatus;
  createdAt: number;
}

export interface MeetingInput {
  title: string;
  scheduledAt?: number | null;
  durationMin?: number;
  joinBeforeHost?: boolean;
  waitingRoom?: boolean;
}

export interface JoinRequest {
  name: string;
  passcode?: string;
  /** 刷新页面或断线后凭它取回原来的身份，避免出现两个自己 */
  ticket?: string;
}

export type JoinResponse =
  | { status: 'waiting-host'; title: string }
  /** 在等候室；用 ticket 连上 WebSocket 等主持人放行，放行后带 ticket 再请求一次 */
  | { status: 'waiting-room'; title: string; ticket: string }
  | {
      status: 'ok';
      title: string;
      number: string;
      /** 以下两项只发给主持人，用于复制邀请和结束会议 */
      passcode?: string;
      meetingId?: string;
      role: Role;
      rights: PublishRights;
      /** 所在分组，0 为主会场 */
      room: number;
      identity: string;
      ticket: string;
      token: string;
    };

export type WatchResponse =
  | { status: 'offline'; title: string }
  /** 人数已满，正在排队；继续请求以保持位置 */
  | { status: 'queue'; title: string; position: number }
  | { status: 'ok'; title: string; meetingId: string; ticket: string };

export interface Recording {
  id: string;
  title: string;
  startedAt: number;
  durationMs: number;
  size: number;
  status: 'recording' | 'processing' | 'ready' | 'failed';
  /** 分享链接里的钥匙；null 表示没有分享 */
  shareKey: string | null;
  /** 到期自动删除的时间；null 表示永久保留 */
  expiresAt: number | null;
}

export interface SharedRecording { title: string; startedAt: number; durationMs: number }

/** 进入当前所在的房间（主会场或分组）；去哪里由后端决定 */
export interface RoomToken { room: number; token: string; rights: PublishRights }

export interface BoardInfo { meetingId: string; title: string; updatedAt: number }

export type MinutesStatus = 'none' | 'queued' | 'running' | 'ready' | 'failed';

/** 会议记录：文字稿和纪要 */
export interface RecordInfo { meetingId: string; title: string; startedAt: number; lines: number; minutes: MinutesStatus }

export interface TranscriptLine { id: number; name: string; text: string; startedAt: number }

export interface MeetingRecord {
  title: string;
  startedAt: number;
  lines: TranscriptLine[];
  minutes: { status: MinutesStatus; markdown: string; edited: boolean; error: string | null };
}

export interface ApiError {
  code: string;
  message: string;
}

export const LIMITS = { name: 30, title: 60, password: 10 } as const;

/** 去掉空格和横线；不是 9 位数字则返回 null */
export function parseMeetingNumber(input: string): string | null {
  const digits = input.replace(/[\s-]/g, '');
  return /^\d{9}$/.test(digits) ? digits : null;
}

export function formatMeetingNumber(number: string): string {
  return number.replace(/(\d{3})(?=\d)/g, '$1 ');
}

/** 整理昵称：去掉控制字符和多余空白 */
export function cleanName(input: string): string {
  return input
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, LIMITS.name);
}
