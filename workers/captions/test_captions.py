"""python -m unittest；切句和文字整理用假的检测与识别，真实模型的测试在 Mac 上才跑。"""
import os
import subprocess
import tempfile
import threading
import time
import unittest
import wave

import numpy as np

from segmenter import FRAME, FRAME_SECONDS, MAX_FRAMES, RATE, Segmenter, Vad, load_model
from text import build_prompt, clean
from transcriber import Job, Transcriber


def frames(pattern: str) -> np.ndarray:
    """v 表示一帧人声，. 表示一帧安静"""
    return np.concatenate([np.full(FRAME, 0.5 if c == "v" else 0.0, np.float32) for c in pattern])


class SegmenterTest(unittest.TestCase):
    def setUp(self):
        self.segmenter = Segmenter(lambda frame: float(frame[0]) * 2)

    def push(self, pattern, now=100.0):
        return self.segmenter.push(frames(pattern), now)

    def finals(self, out):
        return [u for u in out if u.final]

    def test_silence_and_clicks_produce_nothing(self):
        self.assertEqual(self.push("." * 200 + "vv" + "." * 50 + "vvvvv" + "." * 50), [])

    def test_one_sentence_with_preroll_and_time(self):
        out = self.finals(self.push("." * 50 + "v" * 30 + "." * 30))
        self.assertEqual(len(out), 1)
        # 起点往前多留一点，终点含停顿
        self.assertAlmostEqual(out[0].started_at, 100 - (30 + 30 + 7) * FRAME_SECONDS, places=3)
        self.assertEqual(len(out[0].audio), 55 * FRAME)

    def test_short_pause_does_not_split(self):
        self.assertEqual(len(self.finals(self.push("v" * 20 + "." * 10 + "v" * 20 + "." * 20))), 1)
        self.assertEqual(len(self.finals(self.push("v" * 20 + "." * 20 + "v" * 20 + "." * 20))), 2)

    def test_partials_share_id_with_final(self):
        out = self.push("v" * 120 + "." * 20)
        self.assertGreaterEqual(len(out), 3)
        self.assertEqual({u.id for u in out}, {out[0].id})
        self.assertEqual([u.final for u in out], [False] * (len(out) - 1) + [True])

    def test_long_speech_splits_at_quiet_point_without_losing_audio(self):
        out = self.finals(self.push("v" * (MAX_FRAMES - 60) + "." * 8 + "v" * 200 + "." * 20))
        self.assertEqual(len(out), 2)
        self.assertNotEqual(out[0].id, out[1].id)
        self.assertAlmostEqual(out[1].started_at, out[0].ended_at, places=6)
        self.assertEqual(sum(len(u.audio) for u in out), (MAX_FRAMES - 60 + 8 + 200 + 18) * FRAME)

    def test_flush_and_arbitrary_chunk_sizes(self):
        audio = frames("." * 5 + "v" * 40)
        for i in range(0, len(audio), 160):
            self.segmenter.push(audio[i : i + 160], 0)
        self.assertTrue(self.segmenter.speaking)
        self.assertEqual(len(self.segmenter.flush()), 1)
        self.assertEqual(self.segmenter.flush(), [])


class TextTest(unittest.TestCase):
    def test_boilerplate_removed(self):
        for text in ("请不吝点赞 订阅 转发 打赏支持明镜与点点栏目", "明镜需要您的支持 欢迎订阅明镜", "字幕由Amara.org社区提供", "谢谢观看!", "Thank you for watching."):
            self.assertEqual(clean(text), "", text)

    def test_normal_speech_kept(self):
        for text in ("谢谢大家。", "这个点赞功能下周上线。", "Let's start with chapter 3, please."):
            self.assertEqual(clean(text), text)

    def test_simplified_and_punctuation(self):
        self.assertEqual(clean("我們開始吧!今天三件事,考試、作業."), "我们开始吧！今天三件事，考试、作业。")
        self.assertEqual(clean("版本是 3.14, 时间 10:30"), "版本是 3.14, 时间 10:30")

    def test_loops_and_noise(self):
        self.assertEqual(clean("掌握因" + "核" * 80), "掌握因核")
        self.assertEqual(clean(" 。.. "), "")

    def test_prompt_echo(self):
        prompt = build_prompt("zh", "周会", "二叉搜索树、OpenJudge")
        self.assertEqual(clean("以下是普通话会议的记录,使用简体中文和标点符号。", prompt), "")
        self.assertEqual(clean("二叉搜索树", prompt), "二叉搜索树")
        self.assertLess(len(build_prompt("zh", "题" * 100, "词" * 1000)), 300)


class TranscriberTest(unittest.TestCase):
    def test_finals_first_and_stale_partials_skipped(self):
        gate, order, finished = threading.Event(), [], threading.Event()

        def recognize(audio, lang, prompt, final):
            gate.wait(5)
            order.append((audio[0], final))
            return "好"

        t = Transcriber(recognize, lambda: None)
        job = lambda id, n, done=lambda _: None: Job(id, np.array([n]), "zh", None, done)
        t.partial(job("a", 0))
        time.sleep(0.05)
        t.partial(job("a", 1))
        t.partial(job("a", 2))
        t.partial(job("b", 3))
        t.final(job("b", 4))
        t.partial(job("c", 5, lambda _: finished.set()))
        gate.set()
        self.assertTrue(finished.wait(5))
        self.assertEqual(order, [(0, False), (4, True), (2, False), (5, False)])
        t.close()

    def test_failure_does_not_stop_the_thread(self):
        results, finished = [], threading.Event()

        def recognize(audio, *_):
            if audio[0] == 0:
                raise RuntimeError("boom")
            return "好的"

        t = Transcriber(recognize, lambda: None)
        t.final(Job("a", np.array([0]), "zh", None, results.append))
        t.final(Job("b", np.array([1]), "zh", None, lambda text: (results.append(text), finished.set())))
        self.assertTrue(finished.wait(5))
        self.assertEqual(results, ["", "好的"])
        t.close()


@unittest.skipUnless(os.environ.get("IZOOM_REAL_MODEL"), "需要 Mac 上的模型：IZOOM_REAL_MODEL=1")
class RealModelTest(unittest.TestCase):
    SENTENCES = [
        ("二叉搜索树的中序遍历结果是一个递增序列。", ("二叉搜索树", "中序遍历")),
        ("期末考试定在一月八号下午两点。", ("期末考试", "下午")),
        ("OpenJudge 的新版本下周二晚上停机。", ("OpenJudge", "停机")),
    ]

    def test_speech_in_noise_and_silence(self):
        rng = np.random.default_rng(0)
        noise = lambda seconds: rng.normal(0, 0.003, int(seconds * RATE)).astype(np.float32)
        parts = [noise(3)]
        with tempfile.TemporaryDirectory() as folder:
            for i, (sentence, _) in enumerate(self.SENTENCES):
                file = f"{folder}/{i}.wav"
                subprocess.run(["say", "-v", "Tingting", "-o", file, "--data-format=LEI16@16000", sentence], check=True)
                with wave.open(file) as w:
                    voice = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float32) / 32768
                parts += [voice + noise(len(voice) / RATE)[: len(voice)], noise(4)]
        segmenter = Segmenter(Vad(load_model()))
        finals = [u for u in segmenter.push(np.concatenate(parts), 0) if u.final] + segmenter.flush()
        self.assertEqual(len(finals), len(self.SENTENCES), "静音和底噪不应产生句子")

        prompt = build_prompt("zh", "数据结构课", "二叉搜索树、中序遍历、OpenJudge")
        t = Transcriber()
        for utterance, (sentence, words) in zip(finals, self.SENTENCES):
            texts, done = [], threading.Event()
            t.final(Job(utterance.id, utterance.audio, "zh", prompt, lambda text: (texts.append(text), done.set())))
            self.assertTrue(done.wait(30))
            print(f"\n原文 {sentence}\n识别 {texts[0]}")
            for word in words:
                self.assertIn(word, texts[0])
        t.close()


if __name__ == "__main__":
    unittest.main()
