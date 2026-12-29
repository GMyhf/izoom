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
  | { type: 'answer'; questionId: number; text: string }
  | { type: 'board-open'; open: boolean }
  /** 改动过的白板元素 */
  | { type: 'board'; elements: BoardElement[] }
  | { type: 'cursor'; x: number; y: number }
  /** 往一笔批注里追加点；第一次出现的 id 就是新的一笔 */
  | { type: 'ink'; share: string; id: string; color: number; points: number[] }
  | { type: 'ink-undo'; share: string }
  /** all 为真时清掉所有人的，只有主持人和共享者可以 */
  | { type: 'ink-clear'; share: string; all: boolean }
  /** assign：身份 → 第几组（从 1 开始），没列出的留在主会场 */
  | { type: 'breakout-open'; names: string[]; assign: Record<string, number>; minutes: number | null }
  /** room 为 0 表示主会场；对自己使用时，主持人可去任何组，参会者只能回主会场 */
  | { type: 'breakout-move'; identity: string; room: number }
  | { type: 'breakout-close'; seconds: number }
  | { type: 'breakout-broadcast'; text: string }
  /** 结束全部会议。走一直连着的 WebSocket，不依赖浏览器此刻能否新发请求 */
  | { type: 'end' }
  /** 开关字幕与文字记录，或修改语言和专有名词 */
  | { type: 'captions'; on: boolean; lang: CaptionLang; glossary: string };

export type CaptionLang = 'zh' | 'en' | 'auto';
export const GLOSSARY_MAX = 200;

/** Excalidraw 元素；后端只关心这几个字段，其余原样转发 */
export interface BoardElement { id: string; type: string; version: number; versionNonce: number; isDeleted: boolean; [key: string]: unknown }

/** 白板允许的元素类型 */
export const BOARD_TYPES: readonly string[] = ['rectangle', 'diamond', 'ellipse', 'arrow', 'line', 'freedraw', 'text', 'frame'];

export const INK_COLORS = ['#e5484d', '#ffb224', '#30a46c', '#3e8bff'] as const;

/** 一笔批注。坐标是共享画面宽高的比例（0–1），依次为 x、y */
export interface Stroke { id: string; by: string; color: number; points: number[] }

export const BREAKOUT_MAX = 20;
export interface Breakout { names: string[]; endsAt: number | null }

export type ClientMessage = { type: 'hello'; ticket: string } | { type: 'recorder'; key: string } | { type: 'cmd'; id: number; cmd: Command };

export interface Person {
  identity: string;
  name: string;
  role: Role;
  /** 举手时间，用来排先后 */
  handAt: number | null;
  speakAllowed: boolean;
  /** 从观众席请上来的，可以再请回去 */
  promoted: boolean;
  /** 所在分组，0 为主会场 */
  room: number;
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

export interface CaptionsState {
  /** 这台服务器有没有字幕功能 */
  available: boolean;
  status: ProgramStatus;
  lang: CaptionLang;
  /** 仅主持人和联席主持人收到 */
  glossary: string;
}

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
  /** 服务器时间，用来校正倒计时 */
  now: number;
  self: { identity: string; role: Role; draw: boolean; room: number } & PublishRights;
  boardOpen: boolean;
  breakout: Breakout | null;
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
  captions: CaptionsState;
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
  | { type: 'board'; elements: BoardElement[]; full?: true }
  | { type: 'cursor'; identity: string; name: string; x: number; y: number }
  /** full 表示替换现有的全部批注；否则按 id 追加点 */
  | { type: 'ink'; share: string; strokes: Stroke[]; full?: true }
  | { type: 'ink-remove'; share: string; ids: string[] }
  | { type: 'ask-unmute'; from: string }
  /** 同一 id 会更新多次，final 之后不再变；text 为空表示撤掉 */
  | { type: 'caption'; id: string; identity: string; name: string; text: string; final: boolean }
  | { type: 'notice'; text: string }
  | { type: 'ack'; id: number; error?: string };

/** 服务器主动断开的原因；收到后不要自动重连 */
export const CLOSE = { badTicket: 4001, replaced: 4002, removed: 4003, ended: 4004 } as const;
