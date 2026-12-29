import { createContext, useContext, useEffect, useState } from 'react';
import type { Command, MeetingState } from '@izoom/shared';
import type { MeetingLink } from '../link.ts';

export interface MeetingContextValue {
  link: MeetingLink;
  /** 刚入会、状态还没到时为 null */
  state: MeetingState | null;
  hands: Set<string>;
  reactions: Map<string, { emoji: string; key: number }>;
  /** 省电模式开着，别人的摄像头收低一档 */
  saving: boolean;
  /** 发指令；失败时弹出提示并返回 false */
  send: (cmd: Command) => Promise<boolean>;
}

export type Reactions = MeetingContextValue['reactions'];

/** 收到的表情，各显示 5 秒 */
export function useReactions(link: MeetingLink): Reactions {
  const [reactions, setReactions] = useState<Reactions>(new Map());
  useEffect(() => link.onEvent((event) => {
    if (event.type !== 'reaction') return;
    const key = Date.now() + Math.random();
    setReactions((old) => new Map(old).set(event.identity, { emoji: event.emoji, key }));
    setTimeout(() => setReactions((old) => {
      if (old.get(event.identity)?.key !== key) return old;
      const next = new Map(old);
      next.delete(event.identity);
      return next;
    }), 5000);
  }), [link]);
  return reactions;
}

export const MeetingContext = createContext<MeetingContextValue | null>(null);

export function useMeeting(): MeetingContextValue {
  const value = useContext(MeetingContext);
  if (!value) throw new Error('缺少会议上下文');
  return value;
}
