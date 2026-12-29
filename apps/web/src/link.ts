import { CLOSE, type ChatMessage, type Command, type MeetingState, type ServerMessage } from '@izoom/shared';

export interface LinkSnapshot { state: MeetingState | null; chat: ChatMessage[]; connected: boolean }
export type LinkEvent = Extract<ServerMessage, { type: 'reaction' | 'ask-unmute' | 'notice' }>;

const FINAL = new Set<number>(Object.values(CLOSE));

/** 与后端的会议内连接：断线自动重连，指令带回执 */
export class MeetingLink {
  readonly ticket: string;
  snapshot: LinkSnapshot = { state: null, chat: [], connected: false };
  /** 被服务器明确断开时的原因；有值就不会再重连 */
  closeCode: number | undefined;

  #socket: WebSocket | undefined;
  #retry = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #nextId = 1;
  #stopped = false;
  readonly #pending = new Map<number, (error: string | undefined) => void>();
  readonly #listeners = new Set<() => void>();
  readonly #eventListeners = new Set<(event: LinkEvent) => void>();

  constructor(ticket: string) {
    this.ticket = ticket;
    this.#open();
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
  getSnapshot = () => this.snapshot;

  onEvent(listener: (event: LinkEvent) => void) {
    this.#eventListeners.add(listener);
    return () => { this.#eventListeners.delete(listener); };
  }

  /** 等主持人放行；被拒绝或会议结束时返回对应的断开原因 */
  admitted(signal: AbortSignal): Promise<number | null> {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (this.snapshot.state) finish(() => resolve(null));
        else if (this.closeCode !== undefined) finish(() => resolve(this.closeCode!));
      };
      const abort = () => finish(() => reject(signal.reason));
      const finish = (done: () => void) => {
        unsubscribe();
        signal.removeEventListener('abort', abort);
        done();
      };
      const unsubscribe = this.subscribe(check);
      signal.addEventListener('abort', abort);
      check();
    });
  }

  send(cmd: Command): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.#socket?.readyState !== WebSocket.OPEN) return reject(new Error('连接中断，正在重连，请稍后再试'));
      const id = this.#nextId++;
      const timer = setTimeout(() => done('服务器没有回应，请稍后再试'), 10_000);
      const done = (error: string | undefined) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        if (error) reject(new Error(error));
        else resolve();
      };
      this.#pending.set(id, done);
      this.#socket.send(JSON.stringify({ type: 'cmd', id, cmd }));
    });
  }

  close(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#socket?.close();
  }

  #update(change: Partial<LinkSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of [...this.#listeners]) listener();
  }

  #open(): void {
    const socket = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/api/ws`);
    this.#socket = socket;
    socket.onopen = () => socket.send(JSON.stringify({ type: 'hello', ticket: this.ticket }));
    socket.onmessage = (event) => this.#receive(JSON.parse(event.data));
    socket.onclose = ({ code }) => {
      for (const done of [...this.#pending.values()]) done('连接中断，请重试');
      if (this.#stopped) return;
      if (FINAL.has(code)) this.closeCode = code;
      this.#update({ connected: false });
      if (this.closeCode === undefined) this.#timer = setTimeout(() => this.#open(), Math.min(1000 * 2 ** this.#retry++, 10_000));
    };
  }

  #receive(message: ServerMessage): void {
    switch (message.type) {
      case 'waiting':
        this.#retry = 0;
        return this.#update({ connected: true });
      case 'state':
        this.#retry = 0;
        return this.#update({ connected: true, state: message.state });
      case 'chat-history':
        return this.#update({ chat: message.messages });
      case 'chat':
        // 重连时历史和新消息可能重叠
        if (this.snapshot.chat.some((m) => m.id === message.message.id)) return;
        return this.#update({ chat: [...this.snapshot.chat, message.message] });
      case 'ack':
        return this.#pending.get(message.id)?.(message.error);
      default:
        for (const listener of this.#eventListeners) listener(message);
    }
  }
}
