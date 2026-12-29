import { useParticipants } from '@livekit/components-react';
import { useEffect, useState } from 'react';
import { canAssignRole, canManage, isManager, type Command, type MeetingSettings, type Person, type Role } from '@izoom/shared';
import { CamIcon, CamOffIcon, MicIcon, MicOffIcon, MoreIcon } from '../icons.tsx';
import { useMeeting } from './context.ts';

const ROLE_TEXT: Record<Role, string> = { host: '主持人', cohost: '联席主持人', participant: '', viewer: '' };

export function People() {
  const { state, send } = useMeeting();
  const participants = useParticipants();
  const [expanded, setExpanded] = useState<string | null>(null);
  const myRole = state?.self.role ?? 'participant';
  const manager = isManager(myRole);
  const people = new Map(state?.people.map((p) => [p.identity, p]));
  // 自己在最前，其次按举手先后，再是主持人
  const order = (identity: string, local: boolean) => {
    const person = people.get(identity);
    if (local) return -2;
    if (person?.handAt) return person.handAt / 1e14 - 1;
    return person && isManager(person.role) ? 1 : 2;
  };
  const sorted = [...participants].sort((a, b) => order(a.identity, a.isLocal) - order(b.identity, b.isLocal));

  return (
    <>
      {manager && !!state?.waiting.length && (
        <section className="side-section">
          <h3>等候室（{state.waiting.length}）
            {state.waiting.length > 1 && <button onClick={() => send({ type: 'admit-all' })}>全部准许</button>}
          </h3>
          <ul>
            {state.waiting.map((p) => (
              <li key={p.identity}>
                <span>{p.name}</span>
                <span className="row">
                  <button className="primary" onClick={() => send({ type: 'admit', identity: p.identity })}>准许</button>
                  <button onClick={() => send({ type: 'remove', identity: p.identity })}>拒绝</button>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <ul className="side-section" aria-label="在场的人">
        {sorted.map((p) => {
          const person = people.get(p.identity);
          const manageable = !!person && !p.isLocal && canManage(myRole, person.role);
          return (
            <li key={p.identity} data-name={p.name}>
              <span>
                {p.name || p.identity}{p.isLocal && '（我）'}
                {person?.handAt && <span role="img" aria-label="已举手"> ✋</span>}
                {person && ROLE_TEXT[person.role] && <span className="badge">{ROLE_TEXT[person.role]}</span>}
              </span>
              <span className="people-icons">
                {p.isMicrophoneEnabled ? <MicIcon /> : <MicOffIcon />}
                {p.isCameraEnabled ? <CamIcon /> : <CamOffIcon />}
                {manageable && (
                  <button className="icon" aria-label={`管理${p.name}`} aria-expanded={expanded === p.identity} onClick={() => setExpanded(expanded === p.identity ? null : p.identity)}><MoreIcon /></button>
                )}
              </span>
              {manageable && expanded === p.identity && (
                <PersonActions person={person} micOn={p.isMicrophoneEnabled} camOn={p.isCameraEnabled} myRole={myRole} allowUnmute={state!.settings.allowUnmute} onDone={() => setExpanded(null)} />
              )}
            </li>
          );
        })}
      </ul>
      {manager && !!state?.audience.length && <AudienceList />}
      {manager && state && (
        <section className="side-section">
          <button onClick={() => send({ type: 'mute-all' })}>全体静音</button>
          <h3>会议设置</h3>
          <Setting name="waitingRoom" label="启用等候室" />
          <Setting name="locked" label="锁定会议，不再让新人加入" />
          <Setting name="allowUnmute" label="允许参会者自行解除静音" />
          <Setting name="allowShare" label="允许参会者共享屏幕" />
          <Setting name="allowDraw" label="允许参会者书写（白板和批注）" />
          <Setting name="allowChat" label="允许参会者群聊" />
          <Setting name="allowAudienceChat" label="允许观众聊天" />
          {state.removed.length > 0 && (
            <>
              <h3>已移出</h3>
              <ul>
                {state.removed.map((p) => (
                  <li key={p.identity}><span>{p.name}</span><button onClick={() => send({ type: 'unban', identity: p.identity })}>允许回来</button></li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}
    </>
  );
}

const AUDIENCE_SHOWN = 50;

function AudienceList() {
  const { state, send } = useMeeting();
  // 举手的排在前面，按先后；其余只列一部分
  const sorted = [...state!.audience].sort((a, b) => (a.handAt ?? Infinity) - (b.handAt ?? Infinity) || 0);
  return (
    <section className="side-section">
      <h3>观众（{sorted.length}）</h3>
      <ul aria-label="观众">
        {sorted.slice(0, AUDIENCE_SHOWN).map((p) => (
          <li key={p.identity}>
            <span>{p.name}{p.handAt && <span role="img" aria-label="申请发言"> ✋</span>}</span>
            <span className="row">
              <button className={p.handAt ? 'primary' : ''} onClick={() => send({ type: 'promote', identity: p.identity })}>请上台</button>
              <button onClick={() => { if (confirm(`把“${p.name}”移出直播？`)) void send({ type: 'remove', identity: p.identity }); }}>移出</button>
            </span>
          </li>
        ))}
      </ul>
      {sorted.length > AUDIENCE_SHOWN && <p className="muted">只列出前 {AUDIENCE_SHOWN} 人；举手的总会排在前面。</p>}
    </section>
  );
}

function Setting({ name, label }: { name: keyof MeetingSettings; label: string }) {
  const { state, send } = useMeeting();
  const value = state!.settings[name];
  // 点了先显示新值，不等服务器来回；服务器的值到了就以它为准，失败则还原
  const [draft, setDraft] = useState<boolean | null>(null);
  useEffect(() => setDraft(null), [value]);
  const change = async (next: boolean) => {
    setDraft(next);
    if (!(await send({ type: 'settings', change: { [name]: next } }))) setDraft(null);
  };
  return (
    <label className="check">
      <input type="checkbox" checked={draft ?? value} onChange={(e) => void change(e.target.checked)} />{label}
    </label>
  );
}

function PersonActions({ person, micOn, camOn, myRole, allowUnmute, onDone }: {
  person: Person; micOn: boolean; camOn: boolean; myRole: Role; allowUnmute: boolean; onDone: () => void;
}) {
  const { send } = useMeeting();
  const { identity, name, role } = person;
  const act = (cmd: Command) => () => { void send(cmd); onDone(); };
  const canSpeak = role !== 'participant' || allowUnmute || person.speakAllowed;
  return (
    <div className="person-actions">
      {micOn && <button onClick={act({ type: 'mute', identity })}>静音</button>}
      {!micOn && canSpeak && <button onClick={act({ type: 'ask-unmute', identity })}>请对方发言</button>}
      {role === 'participant' && !allowUnmute && (
        <button onClick={act({ type: 'allow-speak', identity, allow: !person.speakAllowed })}>{person.speakAllowed ? '收回发言' : '允许发言'}</button>
      )}
      {camOn && <button onClick={act({ type: 'stop-video', identity })}>停止视频</button>}
      {person.handAt && <button onClick={act({ type: 'lower-hand', identity })}>放下举手</button>}
      {canAssignRole(myRole, role) && (
        <button onClick={act({ type: 'set-cohost', identity, cohost: role !== 'cohost' })}>{role === 'cohost' ? '取消联席主持人' : '设为联席主持人'}</button>
      )}
      {person.promoted && <button onClick={act({ type: 'demote', identity })}>请回观众席</button>}
      <button className="danger" onClick={() => { if (confirm(`把“${name}”移出会议？移出后不能自行回来。`)) act({ type: 'remove', identity })(); }}>移出会议</button>
    </div>
  );
}
