import { useState, type FormEvent } from 'react';
import { isManager, POLL_MAX, type Poll } from '@izoom/shared';
import { useMeeting } from './context.ts';

export function Polls() {
  const { state } = useMeeting();
  const [creating, setCreating] = useState(false);
  if (!state) return <p className="muted">正在连接…</p>;
  const manager = isManager(state.self.role);
  return (
    <div className="polls">
      {manager && !creating && <button className="primary" onClick={() => setCreating(true)}>发起投票</button>}
      {creating && <PollForm onDone={() => setCreating(false)} />}
      {state.polls.length === 0 && !creating && <p className="muted">{manager ? '还没有投票。' : '主持人还没有发起投票。'}</p>}
      {[...state.polls].reverse().map((poll) => <PollCard key={poll.id} poll={poll} manager={manager} />)}
    </div>
  );
}

function PollForm({ onDone }: { onDone: () => void }) {
  const { send } = useMeeting();
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState(['', '']);
  const [multiple, setMultiple] = useState(false);
  const filled = options.filter((o) => o.trim());
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await send({ type: 'poll-create', question, options: filled, multiple })) onDone();
  };
  return (
    <form className="poll" onSubmit={submit}>
      <label>题目<input autoFocus required maxLength={POLL_MAX.question} value={question} onChange={(e) => setQuestion(e.target.value)} /></label>
      {options.map((option, i) => (
        <label key={i}>选项 {i + 1}<input maxLength={POLL_MAX.option} value={option} onChange={(e) => setOptions(options.map((o, j) => (j === i ? e.target.value : o)))} /></label>
      ))}
      {options.length < POLL_MAX.options && <button type="button" onClick={() => setOptions([...options, ''])}>增加选项</button>}
      <label className="check"><input type="checkbox" checked={multiple} onChange={(e) => setMultiple(e.target.checked)} />可以多选</label>
      <p className="muted">不记名；结束投票后所有人都能看到结果。</p>
      <div className="row"><button className="primary" disabled={!question.trim() || filled.length < 2}>开始投票</button><button type="button" onClick={onDone}>取消</button></div>
    </form>
  );
}

function PollCard({ poll, manager }: { poll: Poll; manager: boolean }) {
  const { send } = useMeeting();
  const [choices, setChoices] = useState<number[]>(poll.mine);
  const voted = poll.mine.length > 0;
  const same = choices.length === poll.mine.length && choices.every((c) => poll.mine.includes(c));
  const toggle = (i: number) => setChoices(poll.multiple ? (choices.includes(i) ? choices.filter((c) => c !== i) : [...choices, i]) : [i]);
  return (
    <form className="poll" onSubmit={(e) => { e.preventDefault(); void send({ type: 'poll-vote', pollId: poll.id, choices }); }}>
      <strong>{poll.question}</strong>
      <span className="muted">{poll.open ? (poll.multiple ? '进行中，可多选' : '进行中，单选') : '已结束'}，<span className="num">{poll.voters}</span> 人已投</span>
      {poll.options.map((option, i) => {
        const count = poll.counts?.[i];
        return (
          <div key={i}>
            {poll.open
              ? <label className="check"><input type={poll.multiple ? 'checkbox' : 'radio'} name={`poll-${poll.id}`} checked={choices.includes(i)} onChange={() => toggle(i)} />{option}</label>
              : <span>{option}{poll.mine.includes(i) && '（我选的）'}</span>}
            {count !== undefined && (
              <div className="poll-result"><span className="bar"><span style={{ transform: `scaleX(${poll.voters ? count / poll.voters : 0})` }} /></span><span className="num">{count} 票</span></div>
            )}
          </div>
        );
      })}
      {poll.open && (
        <div className="row">
          <button className="primary" disabled={choices.length === 0 || same}>{voted ? (same ? '已投票' : '改投') : '投票'}</button>
          {manager && <button type="button" onClick={() => send({ type: 'poll-close', pollId: poll.id })}>结束投票</button>}
        </div>
      )}
    </form>
  );
}
