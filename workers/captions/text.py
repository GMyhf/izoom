"""整理识别结果：统一成简体和中文标点，丢掉 Whisper 凭空编出来的内容。"""
from __future__ import annotations

import re

from opencc import OpenCC

_to_simplified = OpenCC("t2s")
_CJK = r"[\u3400-\u9fff]"
# 训练数据里视频字幕的套话；正常开会不会整句说这些
_BOILERPLATE = re.compile(
    r"明镜|點點欄目|点点栏目|不吝点赞|点赞.{0,4}订阅|订阅.{0,6}(转发|打赏|频道)|amara\.org|字幕(由|志愿者|組|组|制作|製作)"
    r"|(谢谢|感谢|多谢)(大家|您|你)?的?(观看|收看|收听)|下(集|期)再见|thanks? (you )?for watching|please subscribe",
    re.I,
)
_LOOP = re.compile(r"(.{1,12}?)\1{4,}")
_PUNCTUATION = {",": "，", "?": "？", "!": "！", ":": "：", ";": "；"}


def build_prompt(lang: str, title: str, glossary: str) -> str | None:
    """提示词只用来引导文风和专有名词，不能太长"""
    if lang == "en":
        return glossary[:300] or None
    words = f"会议主题：{title[:30]}。" + (f"专有名词：{glossary[:200]}。" if glossary else "")
    return f"以下是普通话会议的记录，使用简体中文和标点符号。{words}"


def clean(text: str, prompt: str | None = None) -> str:
    text = _to_simplified.convert(text.strip())
    if _BOILERPLATE.search(text) and len(text) < 60:
        return ""
    # 重复循环：说明识别失控，只留一份
    text = _LOOP.sub(r"\1", text)
    text = re.sub(rf"(?<={_CJK})\s*([,?!:;])\s*", lambda m: _PUNCTUATION[m[1]], text)
    text = re.sub(rf"(?<={_CJK})\.(?=\s|$)", "。", text)
    if not re.search(r"\w", text):
        return ""
    # 把提示词原样吐出来，也是没听清时的表现
    core = re.sub(r"\W", "", text)
    if prompt and len(core) >= 6 and core in re.sub(r"\W", "", prompt):
        return ""
    return text.strip()
