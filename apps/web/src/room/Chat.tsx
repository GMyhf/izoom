import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { canChat, CHAT_MAX, type ChatMessage } from '@izoom/shared';
import { useMeeting } from './context.ts';

/** 选择框里代表“参会者和观众”的值，不会与身份编号重复 */
const AUDIENCE = '*';

const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });

/** 把网址变成链接；其余原样显示为文字 */
function linkify(text: string): ReactNode[] {
  return text.split(/(https?:\/\/[^\s<>"'，。；！？、）】》]+)/g).map((part, i) =>
    i % 2 === 1 ? <a key={i} href={part} target="_blank" rel="noopener noreferrer">{part}</a> : part);
}

export function Chat({ messages }: { messages: ChatMessage[] }) {
  const { state, send } = useMeeting();
  const [text, setText] = useState('');
  const [to, setTo] = useState('');
  const [sending, setSending] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  const atBottom = useRef(true);

  useEffect(() => {
    // 正在往上翻看旧消息时不打扰
    if (atBottom.current && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [messages]);

  if (!state) return <p className="muted">正在连接…</p>;
  const { self, settings, program } = state;
  const viewer = self.role === 'viewer';
  // 直播时参会者要自己选要不要让观众看到，默认不让
  const toAudience = !viewer && program.live !== 'off' && canChat(self.role, settings, 'audience');
  const others = state.people.filter((p) => p.identity !== self.identity && canChat(self.role, settings, p.role));
  const toEveryone = canChat(self.role, settings, viewer ? 'audience' : 'everyone');
  // 选中的人离开了：不能悄悄改发给所有人
  const gone = to !== '' && to !== AUDIENCE && !others.some((p) => p.identity === to);
  const target = to === '' && !toEveryone ? (others[0]?.identity ?? '') : to;
  const blocked = gone || (!toEveryone && target === '') || (to === AUDIENCE && !toAudience);

  const submit = async () => {
    if (!text.trim() || blocked || sending) return;
    setSending(true);
    atBottom.current = true;
    if (await send({ type: 'chat', text, ...(target === AUDIENCE ? { audience: true } : target ? { to: target } : {}) })) setText('');
    setSending(false);
  };
  const onKey = (event: KeyboardEvent) => {
    // 用输入法选字时的回车不发送
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void submit();
  };

  return (
    <div className="chat">
      <ul ref={list} className="chat-list" aria-live="polite" onScroll={(e) => {
        const el = e.currentTarget;
        atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}>
        {messages.length === 0 && <li className="muted">还没有消息。</li>}
        {messages.map((m) => {
          const mine = m.from.identity === self.identity;
          return (
            <li key={m.id} className={m.to ? 'private' : ''}>
              <div className="chat-meta">
                <strong>{mine ? '我' : m.from.name}</strong>
                {!viewer && m.audience && <span className="tag">观众可见</span>}
                {m.to && <span>{mine ? `私聊 ${m.to.name}` : '私聊我'}</span>}
                <time className="num">{timeFormat.format(m.at)}</time>
              </div>
              <div className="chat-text">{linkify(m.text)}</div>
            </li>
          );
        })}
      </ul>
      <form className="chat-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        {!viewer && <label>发给
          <select value={gone ? to : target} onChange={(e) => setTo(e.target.value)}>
            {toEveryone && <option value="">{program.live === 'off' ? '所有人' : '仅参会者'}</option>}
            {(toAudience || to === AUDIENCE) && <option value={AUDIENCE}>参会者和观众</option>}
            {gone && <option value={to}>对方已离开</option>}
            {others.map((p) => <option key={p.identity} value={p.identity}>{p.name}（私聊）</option>)}
          </select>
        </label>}
        {!toEveryone && <p className="muted">{viewer ? '主持人已关闭观众聊天。' : '主持人已关闭群聊，你可以给主持人发消息。'}</p>}
        <textarea aria-label="消息" rows={2} maxLength={CHAT_MAX} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} placeholder="回车发送，Shift+回车换行" />
        <button className="primary" disabled={!text.trim() || blocked || sending}>发送</button>
      </form>
    </div>
  );
}
