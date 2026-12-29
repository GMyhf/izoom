import { createContext, useContext } from 'react';
import type { Command, MeetingState } from '@izoom/shared';

export interface MeetingContextValue {
  /** 刚入会、状态还没到时为 null */
  state: MeetingState | null;
  hands: Set<string>;
  reactions: Map<string, { emoji: string; key: number }>;
  /** 发指令；失败时弹出提示并返回 false */
  send: (cmd: Command) => Promise<boolean>;
}

export const MeetingContext = createContext<MeetingContextValue | null>(null);

export function useMeeting(): MeetingContextValue {
  const value = useContext(MeetingContext);
  if (!value) throw new Error('缺少会议上下文');
  return value;
}
