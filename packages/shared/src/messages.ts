/** 会议内 WebSocket 消息 */
import type { MeetingSettings, PublishRights, Role } from './permissions.ts';

export const REACTIONS = ['👍', '👏', '❤️', '😂', '😮', '🎉'] as const;
export const CHAT_MAX = 2000;
export const QUESTION_MAX = 500;
export const POLL_MAX = { question: 200, option: 100, options: 10 } as const;

/** 需要回执的指令 */
export type Command =
  /** audience 为真时观众也能看到；观众发的一律如此 */
  | { type: 'chat'; text: string; to?: string; audience?: boolean }
  | { type: 'hand'; up: boolean }
  | { type: 'react'; emoji: string }
  | { type: 'admit'; identity: string }
  | { type: 'admit-all' }
  | { type: 'remove'; identity: string }
  | { type: 'unban'; identity: string }
  | { type: 'mute'; identity: string }
  | { type: 'mute-all' }
  | { type: 'ask-unmute'; identity: string }
  | { type: 'stop-video'; identity: string }
  | { type: 'allow-speak'; identity: string; allow: boolean }
  | { type: 'lower-hand'; identity: string }
  | { type: 'set-cohost'; identity: string; cohost: boolean }
  | { type: 'settings'; change: Partial<MeetingSettings> }
  | { type: 'poll-create'; question: string; options: string[]; multiple: boolean }
  | { type: 'poll-vote'; pollId: number; choices: number[] }
  | { type: 'poll-close'; pollId: number }
  | { type: 'record'; on: boolean }
  | { type: 'live'; on: boolean }
  /** 请观众上台；对方确认后进入音视频房间 */
  | { type: 'promote'; identity: string }
  /** 请回观众席；观众自己谢绝上台时对自己使用 */
  | { type: 'demote'; identity: string }
  | { type: 'ask'; text: string }
  | { type: 'answer'; questionId: number; text: string };

export type ClientMessage = { type: 'hello'; ticket: string } | { type: 'cmd'; id: number; cmd: Command };

export interface Person {
  identity: string;
  name: string;
  role: Role;
  /** 举手时间，用来排先后 */
  handAt: number | null;
  speakAllowed: boolean;
  /** 从观众席请上来的，可以再请回去 */
  promoted: boolean;
}

export interface PersonBrief { identity: string; name: string }

export interface Poll {
  id: number;
  question: string;
  options: string[];
  multiple: boolean;
  open: boolean;
  voters: number;
  mine: number[];
  /** 各选项票数：进行中只有主持人能看到，结束后公开 */
  counts: number[] | null;
}

export type ProgramStatus = 'off' | 'starting' | 'on';

export interface ProgramState {
  recording: ProgramStatus;
  live: ProgramStatus;
  /** 每次重新开播都会变，播放器据此重新加载 */
  liveId: string | null;
  viewers: number;
  /** 观众较多，统一降到 360p */
  low: boolean;
}

export interface Question {
  id: number;
  from: PersonBrief;
  text: string;
  at: number;
  /** null 表示还没回答；空串表示已现场回答 */
  answer: string | null;
}

export interface Audience extends PersonBrief { handAt: number | null }

export interface MeetingState {
  self: { identity: string; role: Role } & PublishRights;
  settings: MeetingSettings;
  people: Person[];
  polls: Poll[];
  /** 仅主持人和联席主持人收到 */
  waiting: PersonBrief[];
  removed: PersonBrief[];
  audience: Audience[];
  /** 观看链接用的密码，与入会密码不同 */
  watchPasscode: string | null;
  program: ProgramState;
  /** 观众只看到自己的和已回答的 */
  questions: Question[];
}

export interface ChatMessage {
  id: number;
  from: PersonBrief;
  /** null 表示发给所有人 */
  to: PersonBrief | null;
  /** 观众也能看到 */
  audience: boolean;
  text: string;
  at: number;
}

export type ServerMessage =
  | { type: 'waiting' }
  | { type: 'state'; state: MeetingState }
  | { type: 'chat-history'; messages: ChatMessage[] }
  | { type: 'chat'; message: ChatMessage }
  | { type: 'reaction'; identity: string; emoji: string }
  | { type: 'ask-unmute'; from: string }
  | { type: 'notice'; text: string }
  | { type: 'ack'; id: number; error?: string };

/** 服务器主动断开的原因；收到后不要自动重连 */
export const CLOSE = { badTicket: 4001, replaced: 4002, removed: 4003, ended: 4004 } as const;
