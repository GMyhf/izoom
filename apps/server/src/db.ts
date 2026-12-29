import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** 按顺序执行；上线后只追加，不改已有条目 */
const MIGRATIONS = [
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE meetings (
    id TEXT PRIMARY KEY,
    number TEXT NOT NULL UNIQUE,
    host_user_id TEXT NOT NULL REFERENCES users(id),
    title TEXT NOT NULL,
    passcode TEXT NOT NULL,
    scheduled_at INTEGER,
    duration_min INTEGER NOT NULL,
    join_before_host INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('idle', 'live', 'ended')),
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    ended_at INTEGER
  ) STRICT;
  CREATE INDEX meetings_host ON meetings(host_user_id, created_at);
  CREATE TABLE participants (
    identity TEXT PRIMARY KEY,
    meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id),
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    ticket_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    joined_at INTEGER,
    left_at INTEGER
  ) STRICT;
  CREATE INDEX participants_meeting ON participants(meeting_id);
  `,
  `
  ALTER TABLE meetings ADD COLUMN waiting_room INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE meetings ADD COLUMN locked INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE meetings ADD COLUMN allow_share INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE meetings ADD COLUMN allow_unmute INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE meetings ADD COLUMN allow_chat INTEGER NOT NULL DEFAULT 1;
  -- new：还没过门禁；waiting：在等候室；admitted：已放行；removed：被拒绝或移出
  ALTER TABLE participants ADD COLUMN status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'waiting', 'admitted', 'removed'));
  ALTER TABLE participants ADD COLUMN admitted_at INTEGER;
  ALTER TABLE participants ADD COLUMN client_hash TEXT;
  ALTER TABLE participants ADD COLUMN hand_at INTEGER;
  ALTER TABLE participants ADD COLUMN speak_allowed INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    from_identity TEXT NOT NULL,
    from_name TEXT NOT NULL,
    to_identity TEXT,
    to_name TEXT,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX messages_meeting ON messages(meeting_id, id);
  CREATE TABLE polls (
    id INTEGER PRIMARY KEY,
    meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    question TEXT NOT NULL,
    options TEXT NOT NULL,
    multiple INTEGER NOT NULL,
    open INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX polls_meeting ON polls(meeting_id, id);
  CREATE TABLE votes (
    poll_id INTEGER NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
    identity TEXT NOT NULL,
    choice INTEGER NOT NULL,
    PRIMARY KEY (poll_id, identity, choice)
  ) STRICT, WITHOUT ROWID;
  `,
  `
  ALTER TABLE meetings ADD COLUMN watch_passcode TEXT NOT NULL DEFAULT '';
  UPDATE meetings SET watch_passcode = printf('%06d', abs(random() % 1000000));
  ALTER TABLE meetings ADD COLUMN live_on INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE meetings ADD COLUMN allow_audience_chat INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE participants ADD COLUMN promoted INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN audience INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE questions (
    id INTEGER PRIMARY KEY,
    meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    identity TEXT NOT NULL,
    name TEXT NOT NULL,
    text TEXT NOT NULL,
    answer TEXT,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX questions_meeting ON questions(meeting_id, id);
  -- 一次画面合成（LiveKit egress）；切片放在 data/program/<id>/
  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    meeting_id TEXT NOT NULL,
    egress_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER
  ) STRICT;
  CREATE TABLE recordings (
    id TEXT PRIMARY KEY,
    meeting_id TEXT REFERENCES meetings(id) ON DELETE SET NULL,
    host_user_id TEXT NOT NULL REFERENCES users(id),
    title TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('recording', 'processing', 'ready', 'failed')),
    started_at INTEGER NOT NULL,
    stopped_at INTEGER,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    size INTEGER NOT NULL DEFAULT 0,
    share_key TEXT UNIQUE,
    keep INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX recordings_host ON recordings(host_user_id, started_at);
  `,
  `
  ALTER TABLE meetings ADD COLUMN allow_draw INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE meetings ADD COLUMN board_open INTEGER NOT NULL DEFAULT 0;
  -- 分组讨论：{names, endsAt}；NULL 表示没有分组
  ALTER TABLE meetings ADD COLUMN breakout TEXT;
  ALTER TABLE participants ADD COLUMN room INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE participants ADD COLUMN room_since INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN room INTEGER NOT NULL DEFAULT 0;
  -- 录制页用它接入会议消息，显示白板和批注
  ALTER TABLE runs ADD COLUMN key TEXT;
  CREATE TABLE boards (
    meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
    elements TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  `,
  `
  ALTER TABLE users ADD COLUMN glossary TEXT NOT NULL DEFAULT '';
  ALTER TABLE meetings ADD COLUMN captions_on INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE meetings ADD COLUMN caption_lang TEXT NOT NULL DEFAULT 'zh';
  CREATE TABLE transcript (
    id INTEGER PRIMARY KEY,
    meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    utterance TEXT NOT NULL UNIQUE,
    identity TEXT NOT NULL,
    name TEXT NOT NULL,
    text TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX transcript_meeting ON transcript(meeting_id, started_at);
  CREATE TABLE minutes (
    meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'ready', 'failed')),
    markdown TEXT NOT NULL DEFAULT '',
    edited INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    -- 主持人手动要求的不必等其他会议散场
    urgent INTEGER NOT NULL DEFAULT 0,
    not_before INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  `,
];

export type Db = DatabaseSync;

export function openDb(file: string): Db {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let i = version; i < MIGRATIONS.length; i++) {
    db.exec(`BEGIN; ${MIGRATIONS[i]} PRAGMA user_version = ${i + 1}; COMMIT;`);
  }
  return db;
}
