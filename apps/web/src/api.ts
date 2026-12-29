import type {
  ApiError, BoardElement, BoardInfo, JoinRequest, JoinResponse, Meeting, MeetingInput, MeetingRecord, Recording, RecordInfo, RoomToken, SharedRecording, SystemStatus, User, WatchResponse,
} from '@izoom/shared';

export class RequestError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(status: number, { code, message }: ApiError) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method, signal,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new RequestError(0, { code: 'network', message: '连不上服务器，请检查网络' });
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new RequestError(response.status, data ?? { code: 'unknown', message: `服务器出错（${response.status}）` });
  return data as T;
}

export const api = {
  me: () => request<{ user: User | null }>('GET', '/api/auth/me').then((r) => r.user),
  system: () => request<SystemStatus>('GET', '/api/system'),
  login: (username: string, password: string) => request<User>('POST', '/api/auth/login', { username, password }),
  logout: () => request('POST', '/api/auth/logout', {}),
  changePassword: (current: string, next: string) => request('POST', '/api/auth/password', { current, next }),
  meetings: () => request<Meeting[]>('GET', '/api/meetings'),
  createMeeting: (input: MeetingInput) => request<Meeting>('POST', '/api/meetings', input),
  deleteMeeting: (id: string) => request('DELETE', `/api/meetings/${id}`),
  endMeeting: (id: string, signal?: AbortSignal) => request('POST', `/api/meetings/${id}/end`, {}, signal),
  join: (number: string, body: JoinRequest, signal?: AbortSignal) =>
    request<JoinResponse>('POST', `/api/join/${number}`, body, signal),
  watch: (number: string, body: JoinRequest, signal?: AbortSignal) =>
    request<WatchResponse>('POST', `/api/watch/${number}`, body, signal),
  /** 取当前应在房间的令牌（主会场或分组） */
  room: (number: string, ticket: string, signal?: AbortSignal) => request<RoomToken>('POST', `/api/join/${number}/room`, { ticket }, signal),
  boards: () => request<BoardInfo[]>('GET', '/api/boards'),
  board: (id: string) => request<{ title: string; elements: BoardElement[] }>('GET', `/api/boards/${id}`),
  deleteBoard: (id: string) => request('DELETE', `/api/boards/${id}`),
  records: () => request<RecordInfo[]>('GET', '/api/records'),
  record: (id: string) => request<MeetingRecord>('GET', `/api/records/${id}`),
  deleteRecord: (id: string) => request('DELETE', `/api/records/${id}`),
  makeMinutes: (id: string) => request('POST', `/api/records/${id}/minutes`, {}),
  saveMinutes: (id: string, markdown: string) => request('PUT', `/api/records/${id}/minutes`, { markdown }),
  editLine: (id: string, line: number, text: string) => request('PATCH', `/api/records/${id}/lines/${line}`, { text }),
  deleteLine: (id: string, line: number) => request('DELETE', `/api/records/${id}/lines/${line}`),
  recordings: () => request<Recording[]>('GET', '/api/recordings'),
  updateRecording: (id: string, change: { keep?: boolean; shared?: boolean }) => request<Recording>('PATCH', `/api/recordings/${id}`, change),
  deleteRecording: (id: string) => request('DELETE', `/api/recordings/${id}`),
  shared: (key: string) => request<SharedRecording>('GET', `/api/shared/${key}`),
};

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** 密码放在 # 后面，不会随请求发给服务器，也不会进访问日志 */
export const inviteLink = (number: string, passcode: string) => `${location.origin}/j/${number}#pwd=${passcode}`;
export const watchLink = (number: string, passcode: string) => `${location.origin}/w/${number}#pwd=${passcode}`;
