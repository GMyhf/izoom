import { useEffect, useState, type FormEvent } from 'react';
import { GLOSSARY_MAX, type CaptionLang } from '@izoom/shared';
import { useMeeting } from './context.ts';

interface Entry { id: string; name: string; text: string; at: number }
const SHOWN = 3;
/** 最后一次更新后还显示多久 */
const LINGER = 6000;

/** 画面底部的字幕：最近几句，边说边更新 */
export function Captions() {
  const { link } = useMeeting();
  const [entries, setEntries] = useState<Entry[]>([]);
  useEffect(() => link.onEvent((event) => {
    if (event.type !== 'caption') return;
    const { id, name, text } = event;
    setEntries((old) => {
      const rest = old.filter((e) => e.id !== id);
      if (!text) return rest;
      const entry = { id, name, text, at: Date.now() };
      // 正在说的句子原地更新，不跳到最后
      return old.some((e) => e.id === id) ? old.map((e) => (e.id === id ? entry : e)) : [...rest, entry].slice(-SHOWN);
    });
  }), [link]);
  useEffect(() => {
    if (entries.length === 0) return;
    const timer = setInterval(() => setEntries((old) => (old.some((e) => Date.now() - e.at > LINGER) ? old.filter((e) => Date.now() - e.at <= LINGER) : old)), 1000);
    return () => clearInterval(timer);
  }, [entries.length]);
  if (entries.length === 0) return null;
  return (
    <div className="captions" data-testid="captions">
      {entries.map((e) => <p key={e.id}><b>{e.name}</b>{e.text}</p>)}
    </div>
  );
}

const LANGS: Record<CaptionLang, string> = { zh: '中文（可夹英文）', en: '英文', auto: '自动识别' };

export function CaptionSettings({ show, onShow, onDone }: { show: boolean; onShow: (on: boolean) => void; onDone: () => void }) {
  const { state, send } = useMeeting();
  const { status, lang: currentLang, glossary: currentGlossary } = state!.captions;
  const [lang, setLang] = useState(currentLang);
  const [glossary, setGlossary] = useState(currentGlossary);
  const on = status !== 'off';
  const changed = lang !== currentLang || glossary.trim() !== currentGlossary;
  const apply = async (next: boolean) => {
    if (await send({ type: 'captions', on: next, lang, glossary })) onDone();
  };
  const submit = (event: FormEvent) => { event.preventDefault(); void apply(true); };
  return (
    <form className="caption-settings" onSubmit={submit}>
      <label>会议语言
        <select value={lang} onChange={(e) => setLang(e.target.value as CaptionLang)}>
          {Object.entries(LANGS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label>专有名词（人名、术语，能明显提高准确度）
        <textarea rows={3} maxLength={GLOSSARY_MAX} value={glossary} onChange={(e) => setGlossary(e.target.value)} placeholder="例如：二叉搜索树、中序遍历、OpenJudge" />
      </label>
      {on && <label className="check"><input type="checkbox" checked={show} onChange={(e) => onShow(e.target.checked)} />在我的画面上显示字幕</label>}
      {!on && <button className="primary">开始字幕和文字记录</button>}
      {on && changed && <button className="primary">应用修改</button>}
      {on && <button type="button" onClick={() => void apply(false)}>停止字幕和文字记录</button>}
      <p className="muted">声音只在自己的服务器上处理。散会后会自动写出纪要，在首页“会议记录”里查看。小组讨论不记录。</p>
    </form>
  );
}
