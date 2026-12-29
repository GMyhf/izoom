import { useEffect, useMemo, useState } from 'react';
import { BREAKOUT_MAX, isManager, type Person } from '@izoom/shared';
import { useMeeting } from './context.ts';

/** 距结束还有多久；没有时限返回 null */
export function useCountdown(endsAt: number | null | undefined): string | null {
  const { link } = useMeeting();
  const [, tick] = useState(0);
  useEffect(() => {
    if (!endsAt) return;
    const timer = setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(timer);
  }, [endsAt]);
  if (!endsAt) return null;
  const seconds = Math.max(0, Math.ceil((endsAt - Date.now() - link.clockOffset) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function Breakout() {
  const { state } = useMeeting();
  if (!state) return <p className="muted">正在连接…</p>;
  return state.breakout ? <Running /> : <Setup />;
}

function Setup() {
  const { state, send } = useMeeting();
  const [count, setCount] = useState(2);
  const [minutes, setMinutes] = useState('');
  const [assign, setAssign] = useState<Record<string, number>>({});
  const people = state!.people.filter((p) => !isManager(p.role));
  const groups = Array.from({ length: count }, (_, i) => i + 1);

  const shuffle = (n = count) => {
    const order = people.map((p) => p.identity);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    setAssign(Object.fromEntries(order.map((id, i) => [id, (i % n) + 1])));
  };
  const resize = (n: number) => {
    setCount(n);
    // 组数变少时，去掉已经不存在的安排
    setAssign((old) => Object.fromEntries(Object.entries(old).filter(([, g]) => g <= n)));
  };
  const placed = people.filter((p) => assign[p.identity]).length;

  return (
    <form className="polls" onSubmit={(e) => {
      e.preventDefault();
      void send({ type: 'breakout-open', names: groups.map((g) => `第 ${g} 组`), assign, minutes: minutes ? Number(minutes) : null });
    }}>
      <label>组数
        <select value={count} onChange={(e) => resize(Number(e.target.value))}>
          {Array.from({ length: BREAKOUT_MAX }, (_, i) => <option key={i} value={i + 1}>{i + 1} 组</option>)}
        </select>
      </label>
      <label>讨论时长（分钟，不填则手动收回）<input type="number" min={1} max={480} value={minutes} onChange={(e) => setMinutes(e.target.value)} /></label>
      <button type="button" onClick={() => shuffle()} disabled={people.length === 0}>随机分配</button>
      {people.length === 0 && <p className="muted">还没有参会者可以分组。</p>}
      <ul className="side-section" aria-label="分组安排">
        {people.map((p) => (
          <li key={p.identity}>
            <span>{p.name}</span>
            <select aria-label={`${p.name}的分组`} value={assign[p.identity] ?? 0} onChange={(e) => setAssign({ ...assign, [p.identity]: Number(e.target.value) })}>
              <option value={0}>主会场</option>
              {groups.map((g) => <option key={g} value={g}>第 {g} 组</option>)}
            </select>
          </li>
        ))}
      </ul>
      <p className="muted">已安排 {placed} 人，其余留在主会场。主会场的录制和直播不包含小组讨论。</p>
      <button className="primary" disabled={placed === 0}>开始分组</button>
    </form>
  );
}

function Running() {
  const { state, send } = useMeeting();
  const [text, setText] = useState('');
  const { names, endsAt } = state!.breakout!;
  const left = useCountdown(endsAt);
  const { identity, room } = state!.self;
  const byRoom = useMemo(() => {
    const groups: Person[][] = Array.from({ length: names.length + 1 }, () => []);
    for (const p of state!.people) groups[p.room]?.push(p);
    return groups;
  }, [state, names]);
  return (
    <div className="polls">
      {left && <p>剩余 <strong className="num">{left}</strong></p>}
      <button onClick={() => send({ type: 'breakout-close', seconds: 30 })}>30 秒后收回所有人</button>
      <button onClick={() => send({ type: 'breakout-close', seconds: 0 })}>立即收回</button>
      <form className="chat-form" onSubmit={async (e) => { e.preventDefault(); if (await send({ type: 'breakout-broadcast', text })) setText(''); }}>
        <textarea aria-label="广播" rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder="给所有小组发通知" />
        <button disabled={!text.trim()}>广播</button>
      </form>
      {byRoom.map((people, index) => (
        <section key={index} className="side-section" aria-label={index ? names[index - 1] : '主会场'}>
          <h3>{index ? names[index - 1] : '主会场'}（{people.length}）
            {room === index ? <span>你在这里</span> : <button onClick={() => send({ type: 'breakout-move', identity, room: index })}>{index ? '进入' : '回去'}</button>}
          </h3>
          <ul>
            {people.map((p) => (
              <li key={p.identity}>
                <span>{p.name}{p.identity === identity && '（我）'}{p.handAt && <span role="img" aria-label="已举手"> ✋</span>}</span>
                {p.identity !== identity && p.role !== 'host' && (
                  <select aria-label={`移动${p.name}`} value={p.room} onChange={(e) => send({ type: 'breakout-move', identity: p.identity, room: Number(e.target.value) })}>
                    <option value={0}>主会场</option>
                    {names.map((name, i) => <option key={i} value={i + 1}>{name}</option>)}
                  </select>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
