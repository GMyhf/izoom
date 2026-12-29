import { randomInt, timingSafeEqual } from 'node:crypto';
import {
  cleanName, LIMITS, publishRights,
  type Breakout, type CaptionLang, type Meeting, type MeetingInput, type MeetingSettings, type MeetingStatus, type PublishRights, type Role, type User,
} from '@izoom/shared';
import { newId, newSecret, sha256 } from './auth.ts';
import type { Db } from './db.ts';
import { HttpError } from './errors.ts';

export interface MeetingRow {
  id: string; number: string; host_user_id: string; title: string; passcode: string;
  scheduled_at: number | null; duration_min: number; join_before_host: number;
  status: MeetingStatus; created_at: number; started_at: number | null; ended_at: number | null;
  waiting_room: number; locked: number; allow_share: number; allow_unmute: number; allow_chat: number;
  allow_audience_chat: number; watch_passcode: string; live_on: number;
  allow_draw: number; board_open: number; breakout: string | null;
  captions_on: number; caption_lang: CaptionLang;
}

export interface ParticipantRow {
  identity: string; meeting_id: string; user_id: string | null; name: string; role: Role;
  ticket_hash: string; created_at: number; joined_at: number | null; left_at: number | null;
  status: 'new' | 'waiting' | 'admitted' | 'removed'; admitted_at: number | null; client_hash: string | null;
  hand_at: number | null; speak_allowed: number; promoted: number;
  room: number; room_since: number;
}

export const toMeeting = (row: MeetingRow): Meeting => ({
  id: row.id, number: row.number, title: row.title, passcode: row.passcode,
  scheduledAt: row.scheduled_at, durationMin: row.duration_min,
  joinBeforeHost: row.join_before_host === 1, waitingRoom: row.waiting_room === 1, status: row.status, createdAt: row.created_at,
});

export const settingsOf = (row: MeetingRow): MeetingSettings => ({
  waitingRoom: row.waiting_room === 1, locked: row.locked === 1, allowShare: row.allow_share === 1,
  allowUnmute: row.allow_unmute === 1, allowChat: row.allow_chat === 1, allowAudienceChat: row.allow_audience_chat === 1,
  allowDraw: row.allow_draw === 1,
});

/** 小组里不受主会场的发言和共享限制 */
export const rightsOf = (person: ParticipantRow, meeting: MeetingRow): PublishRights =>
  person.room > 0 ? { speak: true, share: true } : publishRights(person.role, settingsOf(meeting), person.speak_allowed === 1);

export const breakoutOf = (row: MeetingRow): Breakout | null => (row.breakout ? JSON.parse(row.breakout) as Breakout : null);

/** LiveKit 房间名：主会场就是会议编号，分组加后缀。会议编号是 base64url，不含冒号 */
export const roomName = (meetingId: string, room: number): string => (room > 0 ? `${meetingId}:${room}` : meetingId);
export function parseRoomName(name: string): { meetingId: string; room: number } {
  const [meetingId, room = '0'] = name.split(':');
  return { meetingId, room: Number(room) };
}
/** 会议可能用到的全部房间 */
export const allRooms = (row: MeetingRow): string[] =>
  Array.from({ length: (breakoutOf(row)?.names.length ?? 0) + 1 }, (_, i) => roomName(row.id, i));

const SETTING_COLUMNS: Record<keyof MeetingSettings, string> = {
  waitingRoom: 'waiting_room', locked: 'locked', allowShare: 'allow_share', allowUnmute: 'allow_unmute', allowChat: 'allow_chat',
  allowAudienceChat: 'allow_audience_chat', allowDraw: 'allow_draw',
};

export function updateSettings(db: Db, meetingId: string, change: Partial<MeetingSettings>): void {
  for (const key of Object.keys(SETTING_COLUMNS) as (keyof MeetingSettings)[]) {
    if (typeof change[key] === 'boolean') {
      db.prepare(`UPDATE meetings SET ${SETTING_COLUMNS[key]} = ? WHERE id = ?`).run(change[key] ? 1 : 0, meetingId);
    }
  }
}

const randomDigits = (length: number) => Array.from({ length }, () => randomInt(10)).join('');

export function createMeeting(db: Db, host: User, input: MeetingInput): Meeting {
  const title = input.title.replace(/\s+/g, ' ').trim().slice(0, LIMITS.title) || `${host.displayName}的会议`;
  const insert = db.prepare(
    `INSERT INTO meetings (id, number, host_user_id, title, passcode, scheduled_at, duration_min, join_before_host, waiting_room, watch_passcode, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?)`,
  );
  const id = newId();
  for (let attempt = 0; ; attempt++) {
    // 首位不为 0，避免口头报号时漏掉
    const number = `${randomInt(1, 10)}${randomDigits(8)}`;
    try {
      insert.run(id, number, host.id, title, randomDigits(6), input.scheduledAt ?? null,
        input.durationMin ?? 60, input.joinBeforeHost ? 1 : 0, input.waitingRoom ? 1 : 0, randomDigits(6), Date.now());
      break;
    } catch (error) {
      if (attempt >= 5 || !String(error).includes('meetings.number')) throw error;
    }
  }
  return toMeeting(db.prepare('SELECT * FROM meetings WHERE id = ?').get(id) as unknown as MeetingRow);
}

export function listMeetings(db: Db, userId: string): Meeting[] {
  const rows = db
    .prepare(`SELECT * FROM meetings WHERE host_user_id = ? AND status != 'ended'
              ORDER BY scheduled_at IS NULL DESC, scheduled_at, created_at DESC LIMIT 100`)
    .all(userId) as unknown as MeetingRow[];
  return rows.map(toMeeting);
}

export const meetingById = (db: Db, id: string) =>
  db.prepare('SELECT * FROM meetings WHERE id = ?').get(id) as unknown as MeetingRow | undefined;

export const meetingByNumber = (db: Db, number: string) =>
  db.prepare('SELECT * FROM meetings WHERE number = ?').get(number) as unknown as MeetingRow | undefined;

/** 取自己主持的会议；不存在和不是自己的返回同样的错误 */
export function ownMeeting(db: Db, id: string, userId: string): MeetingRow {
  const row = db.prepare('SELECT * FROM meetings WHERE id = ? AND host_user_id = ?').get(id, userId);
  if (!row) throw new HttpError(404, 'not-found', '会议不存在');
  return row as unknown as MeetingRow;
}

export function setStatus(db: Db, id: string, status: MeetingStatus): void {
  const now = Date.now();
  if (status === 'live') {
    db.prepare(`UPDATE meetings SET status = 'live', started_at = COALESCE(started_at, ?) WHERE id = ? AND status != 'ended'`).run(now, id);
  } else if (status === 'ended') {
    db.prepare(`UPDATE meetings SET status = 'ended', ended_at = ?, captions_on = 0 WHERE id = ?`).run(now, id);
  } else {
    // 人都走了：下次开会重新过门禁，临时任命和限制也一并清掉
    const { changes } = db.prepare(`UPDATE meetings SET status = 'idle', locked = 0, allow_share = 1, allow_unmute = 1, allow_chat = 1, allow_audience_chat = 1,
                                    allow_draw = 1, board_open = 0, breakout = NULL, captions_on = 0
                                    WHERE id = ? AND status = 'live'`).run(id);
    if (changes) {
      // 还连着的等候者和观众保持原状，主持人回来后接着用；请上台的观众回到观众席
      db.prepare(`UPDATE participants SET
                  status = CASE WHEN status = 'waiting' OR (status = 'admitted' AND (role = 'viewer' OR promoted = 1)) THEN status ELSE 'new' END,
                  role = CASE WHEN promoted = 1 THEN 'viewer' WHEN role = 'cohost' THEN 'participant' ELSE role END,
                  hand_at = NULL, speak_allowed = 0, promoted = 0, room = 0 WHERE meeting_id = ?`).run(id);
    }
  }
}

export function passcodeMatches(expected: string, passcode: string): boolean {
  return timingSafeEqual(Buffer.from(sha256(expected)), Buffer.from(sha256(passcode)));
}

/** 同一浏览器里被移出过就算，换个凭据也不行 */
const isBanned = (db: Db, meetingId: string, clientHash: string): boolean => !!db
  .prepare(`SELECT 1 FROM participants WHERE meeting_id = ? AND client_hash = ? AND status = 'removed'`).get(meetingId, clientHash);

export function registerViewer(db: Db, meeting: MeetingRow, rawName: string, clientHash: string, oldTicket?: string): { person: ParticipantRow; ticket: string } {
  const name = cleanName(rawName);
  if (!name) throw new HttpError(400, 'bad-name', '请填写昵称');
  const previous = oldTicket ? participantByTicket(db, oldTicket, meeting.id) : undefined;
  if (previous?.status === 'removed' || isBanned(db, meeting.id, clientHash)) throw new HttpError(403, 'removed', '主持人没有同意你进入这场会议');
  if (previous && oldTicket && previous.status === 'admitted' && (previous.role === 'viewer' || previous.promoted)) {
    db.prepare('UPDATE participants SET name = ? WHERE identity = ?').run(name, previous.identity);
    return { person: participantById(db, meeting.id, previous.identity)!, ticket: oldTicket };
  }
  const identity = `p_${newId()}`;
  const ticket = newSecret();
  const now = Date.now();
  db.prepare(`INSERT INTO participants (identity, meeting_id, name, role, ticket_hash, created_at, status, admitted_at, client_hash)
              VALUES (?, ?, ?, 'viewer', ?, ?, 'admitted', ?, ?)`).run(identity, meeting.id, name, sha256(ticket), now, now, clientHash);
  return { person: participantById(db, meeting.id, identity)!, ticket };
}

/** 用凭据找人；meetingId 用来确认凭据属于这场会议 */
export function participantByTicket(db: Db, ticket: string, meetingId?: string): ParticipantRow | undefined {
  const row = db.prepare('SELECT * FROM participants WHERE ticket_hash = ?').get(sha256(ticket)) as unknown as ParticipantRow | undefined;
  return row && (!meetingId || row.meeting_id === meetingId) ? row : undefined;
}

export const participantById = (db: Db, meetingId: string, identity: string) =>
  db.prepare('SELECT * FROM participants WHERE meeting_id = ? AND identity = ?')
    .get(meetingId, identity) as unknown as ParticipantRow | undefined;

/** 登记入会者并过门禁。带旧凭据回来的沿用原身份和凭据：凭据不轮换，响应丢失后重试也不会变成两个人。 */
export function registerParticipant(
  db: Db, meeting: MeetingRow,
  { name: rawName, isHost, userId, ticket: oldTicket, clientHash }:
  { name: string; isHost: boolean; userId: string | null; ticket?: string; clientHash: string },
): { person: ParticipantRow; ticket: string } {
  const name = cleanName(rawName);
  if (!name) throw new HttpError(400, 'bad-name', '请填写昵称');
  const previous = oldTicket ? participantByTicket(db, oldTicket, meeting.id) : undefined;

  let status: ParticipantRow['status'] = 'admitted';
  if (!isHost) {
    if (previous?.status === 'removed' || isBanned(db, meeting.id, clientHash)) throw new HttpError(403, 'removed', '主持人没有同意你进入这场会议');
    // 已放行的人断线重进，不受锁定和等候室影响
    if (previous?.status !== 'admitted' || previous.role === 'viewer') {
      if (meeting.locked) throw new HttpError(403, 'meeting-locked', '会议已锁定，暂时不能加入');
      if (meeting.waiting_room) status = 'waiting';
    }
  }

  const role: Role = isHost ? 'host' : previous?.role === 'cohost' ? 'cohost' : 'participant';
  const now = Date.now();
  const admittedAt = status === 'admitted' ? now : null;
  const identity = previous?.identity ?? `p_${newId()}`;
  const ticket = previous && oldTicket ? oldTicket : newSecret();
  if (previous) {
    db.prepare(`UPDATE participants SET name = ?, role = ?, user_id = ?, client_hash = ?, status = ?,
                admitted_at = COALESCE(admitted_at, ?) WHERE identity = ?`)
      .run(name, role, userId, clientHash, status, admittedAt, identity);
  } else {
    db.prepare(`INSERT INTO participants (identity, meeting_id, user_id, name, role, ticket_hash, created_at, status, admitted_at, client_hash)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(identity, meeting.id, userId, name, role, sha256(ticket), now, status, admittedAt, clientHash);
  }
  return { person: participantById(db, meeting.id, identity)!, ticket };
}
