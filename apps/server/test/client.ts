import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import type { Command, Meeting, MeetingState, ServerMessage } from '@izoom/shared';
import { app, joinOk, login, newMeeting, post } from './helpers.ts';

/** 测试用客户端：记下收到的消息，发指令并等回执 */
export class Client {
  readonly messages: ServerMessage[] = [];
  closed: number | undefined;
  #socket: WebSocket;
  #nextId = 1;

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.on('message', (data) => this.messages.push(JSON.parse(String(data))));
    socket.on('close', (code) => { this.closed = code; });
  }

  static open(ticket: string): Promise<Client> { return Client.#connect({ type: 'hello', ticket }); }
  static recorder(key: string): Promise<Client> { return Client.#connect({ type: 'recorder', key }); }

  static async #connect(hello: object): Promise<Client> {
    const { port } = app.server.address() as AddressInfo;
    const client = new Client(new WebSocket(`ws://127.0.0.1:${port}/api/ws`));
    await once(client.#socket, 'open');
    client.#socket.send(JSON.stringify(hello));
    await until(() => client.closed !== undefined || client.messages.some((m) => m.type === 'state' || m.type === 'waiting'));
    return client;
  }

  async send(cmd: Command | object): Promise<string | undefined> {
    const id = this.#nextId++;
    this.#socket.send(JSON.stringify({ type: 'cmd', id, cmd }));
    const find = () => this.messages.find((m) => m.type === 'ack' && m.id === id);
    await until(() => !!find());
    await settle();
    return (find() as { error?: string }).error;
  }

  async ok(cmd: Command): Promise<void> { assert.equal(await this.send(cmd), undefined); }
  async denied(cmd: Command | object): Promise<void> { assert.ok(await this.send(cmd), `应被拒绝：${JSON.stringify(cmd)}`); }

  get state(): MeetingState {
    const last = this.messages.findLast((m) => m.type === 'state');
    assert.ok(last?.type === 'state', '还没有收到状态');
    return last.state;
  }
  get texts(): string[] {
    return this.messages.flatMap((m) => (m.type === 'chat' ? [m.message.text] : m.type === 'chat-history' ? m.messages.map((x) => x.text) : []));
  }
  close() { this.#socket.close(); }
}

export const settle = () => new Promise((r) => setTimeout(r, 60));
export async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('等待超时');
}

export async function start(input: object = {}) {
  const cookie = await login();
  const meeting = await newMeeting(cookie, { title: '周会', ...input });
  const info = await joinOk(meeting, { name: '王老师' }, cookie);
  return { cookie, meeting, info, host: await Client.open(info.ticket) };
}

export async function guest(meeting: Meeting, name: string, client = name) {
  const info = await joinOk(meeting, { name, passcode: meeting.passcode }, `izoom_client=${encodeURIComponent(client)}`);
  return { info, id: info.identity, client: await Client.open(info.ticket) };
}

export const joinAs = async (meeting: Meeting, client: string, ticket?: string) =>
  post(`/api/join/${meeting.number}`, { name: client, passcode: meeting.passcode, ...(ticket ? { ticket } : {}) }, `izoom_client=${encodeURIComponent(client)}`);
