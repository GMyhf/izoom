import { useState } from 'react';
import { isManager, QUESTION_MAX, type Question } from '@izoom/shared';
import { useMeeting } from './context.ts';

export function Questions() {
  const { state, send } = useMeeting();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  if (!state) return <p className="muted">正在连接…</p>;
  const manager = isManager(state.self.role);
  // 没回答的在前
  const sorted = [...state.questions].sort((a, b) => Number(a.answer !== null) - Number(b.answer !== null) || b.id - a.id);
  const ask = async () => {
    setBusy(true);
    if (await send({ type: 'ask', text })) setText('');
    setBusy(false);
  };
  return (
    <div className="polls">
      {!manager && (
        <form className="chat-form" onSubmit={(e) => { e.preventDefault(); void ask(); }}>
          <textarea aria-label="问题" rows={2} maxLength={QUESTION_MAX} value={text} onChange={(e) => setText(e.target.value)} placeholder="向主持人提问，回答后所有人可见" />
          <button className="primary" disabled={!text.trim() || busy}>提问</button>
        </form>
      )}
      {sorted.length === 0 && <p className="muted">还没有问题。</p>}
      {sorted.map((q) => <Card key={q.id} question={q} manager={manager} mine={q.from.identity === state.self.identity} />)}
    </div>
  );
}

function Card({ question: q, manager, mine }: { question: Question; manager: boolean; mine: boolean }) {
  const { send } = useMeeting();
  const [reply, setReply] = useState('');
  const answer = (text: string) => void send({ type: 'answer', questionId: q.id, text });
  return (
    <article className="poll">
      <span className="muted">{mine ? '我' : q.from.name}</span>
      <div className="chat-text">{q.text}</div>
      {q.answer !== null && <div className="answer">{q.answer || '已现场回答'}</div>}
      {q.answer === null && !manager && <span className="muted">等待回答</span>}
      {q.answer === null && manager && (
        <form className="chat-form" onSubmit={(e) => { e.preventDefault(); answer(reply); }}>
          <textarea aria-label="回答" rows={2} value={reply} onChange={(e) => setReply(e.target.value)} placeholder="文字回答" />
          <div className="row"><button className="primary" disabled={!reply.trim()}>回答</button><button type="button" onClick={() => answer('')}>已现场回答</button></div>
        </form>
      )}
    </article>
  );
}
