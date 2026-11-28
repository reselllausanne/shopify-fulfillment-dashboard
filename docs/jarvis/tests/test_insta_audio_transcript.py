"""Run: python3 -m unittest discover -s docs/jarvis/tests -v  (stdlib only: no network, no Whisper model, no ffmpeg needed)."""
import io, json, math, os, struct, sys, tempfile, unittest, wave
from contextlib import redirect_stderr, redirect_stdout

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "bin"))
import insta_audio_transcript as iat
import jarvis_web as jw


def write_wav(path, seconds=1.0, amp=8000, rate=16000):
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        n = int(seconds * rate)
        w.writeframes(b"".join(struct.pack("<h", int(amp * math.sin(i / 20.0))) for i in range(n)) if amp else b"\x00\x00" * n)


class Seg:
    def __init__(self, start, end, text, lp=-0.2, ns=0.1):
        self.start, self.end, self.text, self.avg_logprob, self.no_speech_prob = start, end, text, lp, ns


class Info:
    language, language_probability = "fr", 0.97


class FakeModel:
    def __init__(self, segs):
        self.segs, self.calls = segs, []

    def transcribe(self, audio, **kw):
        self.calls.append(kw)
        return iter(self.segs), Info()


def fake_runner(has_audio=True, duration=12.0, wav_amp=8000, rc=0, write_output=True):
    cmds = []

    def run(cmd, timeout):
        cmds.append(cmd)
        if cmd[0] == "ffprobe":
            return type("R", (), {"stdout": json.dumps({"streams": [{"codec_type": "video"}] + ([{"codec_type": "audio"}] if has_audio else []),
                                                         "format": {"duration": str(duration)}}), "returncode": 0, "stderr": ""})()
        if write_output:
            write_wav(cmd[-1], 1.0, wav_amp)
        return type("R", (), {"stdout": "", "returncode": rc, "stderr": "boom"})()
    run.cmds = cmds
    return run


def tmp_video(d, name="v.mp4", size=2000):
    p = os.path.join(d, name)
    with open(p, "wb") as f:
        f.write(b"x" * size)
    return p


class PathTest(unittest.TestCase):
    def test_valid(self):
        with tempfile.TemporaryDirectory() as d:
            p = tmp_video(d)
            self.assertEqual(iat.validate_input_path(p), os.path.realpath(p))

    def test_rejects(self):
        with tempfile.TemporaryDirectory() as d:
            big = tmp_video(d, "big.mp4", 2 * 1024 * 1024)
            for bad, mb in [("https://www.instagram.com/reel/x.mp4", 100), ("http://127.0.0.1/a.mp4", 100), ("file:///etc/passwd", 100), ("ftp://a/b", 100),
                            ("//host/share/a.mp4", 100), ("", 100), (None, 100), ("a\x00b", 100), (os.path.join(d, "missing.mp4"), 100), (d, 100), (big, 1)]:
                with self.assertRaises(iat.UsageError, msg=str(bad)):
                    iat.validate_input_path(bad, mb)
            open(os.path.join(d, "empty.mp4"), "w").close()
            with self.assertRaises(iat.UsageError):
                iat.validate_input_path(os.path.join(d, "empty.mp4"))

    def test_dash_prefixed_name_cannot_become_ffmpeg_option(self):
        with tempfile.TemporaryDirectory() as d:
            cwd = os.getcwd()
            os.chdir(d)
            try:
                tmp_video(d, "-i.mp4")
                p = iat.validate_input_path("-i.mp4")
                self.assertTrue(os.path.isabs(p))
                cmd = iat.build_ffmpeg_cmd(p, "/tmp/o.wav", 60)
                self.assertEqual(cmd[cmd.index("-i") + 1], p)
            finally:
                os.chdir(cwd)

    def test_model_dir_inside_repo_refused(self):
        with self.assertRaises(iat.UsageError):
            iat.validate_model_dir(os.path.join(iat.REPO_ROOT, "docs", "jarvis", "models"))
        with self.assertRaises(iat.UsageError):
            iat.validate_model_dir(iat.REPO_ROOT)
        self.assertEqual(iat.validate_model_dir("/tmp/whisper-models-x"), os.path.realpath("/tmp/whisper-models-x"))
        self.assertIsNone(iat.validate_model_dir(None))


class FfmpegTest(unittest.TestCase):
    def test_cmd_is_local_only(self):
        c = iat.build_ffmpeg_cmd("/a/b.mp4", "/t/o.wav", 300)
        self.assertEqual(c[c.index("-protocol_whitelist") + 1], "file")
        self.assertLess(c.index("-protocol_whitelist"), c.index("-i"))
        for flag in ("-vn", "-ac", "-ar"):
            self.assertIn(flag, c)
        self.assertEqual(c[c.index("-ar") + 1], "16000")
        self.assertEqual(c[c.index("-t") + 1], "300")

    def test_probe(self):
        r = iat.probe_media("/x.mp4", fake_runner(True, 9.5))
        self.assertEqual(r, {"has_audio": True, "duration": 9.5})
        self.assertFalse(iat.probe_media("/x.mp4", fake_runner(False))["has_audio"])
        with self.assertRaises(RuntimeError):
            iat.probe_media("/x.mp4", lambda cmd, t: type("R", (), {"stdout": "{}"})())


class FormatTest(unittest.TestCase):
    def test_timestamps_and_text(self):
        self.assertEqual(iat.fmt_ts(0), "00:00.0")
        self.assertEqual(iat.fmt_ts(75.26), "01:15.3")
        self.assertEqual(iat.format_text([{"start": 0, "end": 7.3, "text": "Hello"}, {"start": 8, "end": 10, "text": "World"}]),
                         "[00:00.0 -> 00:07.3] Hello\n[00:08.0 -> 00:10.0] World")

    def test_wav_levels(self):
        with tempfile.TemporaryDirectory() as d:
            loud, quiet = os.path.join(d, "l.wav"), os.path.join(d, "q.wav")
            write_wav(loud, 1.0, 8000)
            write_wav(quiet, 1.0, 0)
            peak, rms, secs = iat.wav_levels(loud)
            self.assertGreater(peak, -20)
            self.assertAlmostEqual(secs, 1.0, places=1)
            self.assertLess(iat.wav_levels(quiet)[0], iat.SILENCE_PEAK_DBFS)

    def test_confidence_rules(self):
        good = [{"avg_logprob": -0.2, "no_speech_prob": 0.1}]
        self.assertEqual(iat.confidence_for("ok", 0.95, good, "one two three four five"), "probable")
        self.assertEqual(iat.confidence_flags(0.4, good, "one two three four"), ["low_language_probability"])
        self.assertIn("low_avg_logprob", iat.confidence_flags(0.9, [{"avg_logprob": -0.9, "no_speech_prob": 0.1}], "a b c d e"))
        self.assertIn("high_no_speech_prob", iat.confidence_flags(0.9, [{"avg_logprob": -0.1, "no_speech_prob": 0.7}], "a b c d e"))
        self.assertIn("very_short_text", iat.confidence_flags(0.9, good, "yes"))
        for st in ("no_audio", "silent", "no_speech", "failed"):
            self.assertEqual(iat.confidence_for(st, 0.99, good, "plenty of words in here ok"), "incertain")


class TranscribeTest(unittest.TestCase):
    def make(self, d, segs=None, model=None, **kw):
        m = model or FakeModel(segs if segs is not None else [Seg(0, 2.0, " Bonjour tout le monde "), Seg(2.0, 4.5, "voici mon offre")])
        t = iat.Transcriber("base", model_factory=lambda target, **k: m, run=kw.pop("run", fake_runner()), log=os.path.join(d, "l.jsonl"),
                            loader=lambda wav: [0.0], **kw)
        return t, m

    def test_ok_flow_and_json_shape(self):
        with tempfile.TemporaryDirectory() as d:
            t, m = self.make(d)
            r = t.transcribe(tmp_video(d))
            self.assertEqual((r["status"], r["language"], r["confidence"]), ("ok", "fr", "probable"))
            self.assertEqual(r["text"], "Bonjour tout le monde voici mon offre")
            self.assertEqual(r["segments"][0], {"start": 0.0, "end": 2.0, "text": "Bonjour tout le monde", "avg_logprob": -0.2, "no_speech_prob": 0.1})
            for k in ("model", "timings", "audio_seconds", "language_probability", "file", "generated_at", "note", "reason", "confidence_flags"):
                self.assertIn(k, r | {"confidence_flags": 1})
            self.assertEqual(r["model"]["engine"], "faster-whisper (local, no API)")
            self.assertEqual(r["file"], "v.mp4")
            json.dumps(r)
            self.assertEqual(m.calls[0]["vad_filter"], True)
            self.assertEqual(m.calls[0]["temperature"], [0.0])

    def test_model_loaded_once_for_several_files(self):
        with tempfile.TemporaryDirectory() as d:
            n = []
            m = FakeModel([Seg(0, 1, "one two three four five")])

            def factory(target, **k):
                n.append(1)
                return m
            t = iat.Transcriber("base", model_factory=factory, run=fake_runner(), log=os.path.join(d, "l.jsonl"), loader=lambda w: [0.0])
            t.transcribe(tmp_video(d, "a.mp4"))
            t.transcribe(tmp_video(d, "b.mp4"))
            self.assertEqual(len(n), 1)

    def test_no_audio_silent_no_speech_failed_are_uncertain(self):
        with tempfile.TemporaryDirectory() as d:
            v = tmp_video(d)
            r = self.make(d, run=fake_runner(has_audio=False))[0].transcribe(v)
            self.assertEqual((r["status"], r["confidence"]), ("no_audio", "incertain"))
            r = self.make(d, run=fake_runner(wav_amp=0))[0].transcribe(v)
            self.assertEqual((r["status"], r["confidence"]), ("silent", "incertain"))
            t, m = self.make(d, segs=[])
            r = t.transcribe(v)
            self.assertEqual((r["status"], r["confidence"], r["text"]), ("no_speech", "incertain", ""))
            r = self.make(d, run=fake_runner(rc=1, write_output=False))[0].transcribe(v)
            self.assertEqual((r["status"], r["confidence"]), ("failed", "incertain"))

    def test_silent_never_loads_model(self):
        with tempfile.TemporaryDirectory() as d:
            n = []
            t = iat.Transcriber("base", model_factory=lambda *a, **k: n.append(1), run=fake_runner(wav_amp=0), log=os.path.join(d, "l.jsonl"))
            self.assertEqual(t.transcribe(tmp_video(d))["status"], "silent")
            self.assertEqual(n, [])

    def test_too_long_and_bad_input(self):
        with tempfile.TemporaryDirectory() as d:
            t, _ = self.make(d, run=fake_runner(duration=900), max_seconds=300)
            r = t.transcribe(tmp_video(d))
            self.assertEqual(r["status"], "failed")
            self.assertIn("too long", r["reason"])
            r = t.transcribe("https://example.com/a.mp4")
            self.assertEqual((r["status"], r.get("usage_error")), ("failed", True))

    def test_model_unavailable_reported_no_retry(self):
        with tempfile.TemporaryDirectory() as d:
            n = []

            def factory(target, **k):
                n.append(1)
                raise OSError("not found, token=hf_abcdefSECRET123")
            t = iat.Transcriber("base", offline=True, model_factory=factory, run=fake_runner(), log=os.path.join(d, "l.jsonl"))
            r = t.transcribe(tmp_video(d))
            self.assertEqual(r["status"], "failed")
            self.assertIn("offline mode", r["reason"])
            self.assertEqual(len(n), 1)

    def test_transcription_exception_is_a_status_not_a_crash(self):
        with tempfile.TemporaryDirectory() as d:
            class Bad:
                def transcribe(self, *a, **k):
                    raise RuntimeError("decoder blew up")
            t, _ = self.make(d, model=Bad())
            r = t.transcribe(tmp_video(d))
            self.assertEqual((r["status"], r["confidence"]), ("failed", "incertain"))

    def test_log_has_no_content_or_path(self):
        with tempfile.TemporaryDirectory() as d:
            t, _ = self.make(d)
            t.transcribe(tmp_video(d))
            with open(os.path.join(d, "l.jsonl")) as fh:
                row = fh.read()
            self.assertNotIn("Bonjour", row)
            self.assertNotIn(d, row)
            self.assertIn("insta_audio_transcript", row)


class ModelLoadTest(unittest.TestCase):
    def setUp(self):
        self._env = dict(os.environ)

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self._env)

    def test_offline_mode_and_token_stripping(self):
        os.environ["HF_TOKEN"] = "hf_SECRETTOKEN123456"
        os.environ["HUGGING_FACE_HUB_TOKEN"] = "hf_OTHER123456"
        seen = {}

        def factory(target, **kw):
            seen.update(target=target, kw=kw, env_offline=os.environ.get("HF_HUB_OFFLINE"), tok=os.environ.get("HF_TOKEN"), tok2=os.environ.get("HUGGING_FACE_HUB_TOKEN"))
            return object()
        iat.load_model("base", "/tmp/models-x", offline=True, factory=factory)
        self.assertEqual(seen["env_offline"], "1")
        self.assertTrue(seen["kw"]["local_files_only"])
        self.assertIsNone(seen["tok"])
        self.assertIsNone(seen["tok2"])
        self.assertEqual(seen["kw"]["download_root"], "/tmp/models-x")
        self.assertEqual(seen["kw"]["device"], "cpu")
        self.assertEqual(seen["kw"]["compute_type"], "int8")

    def test_online_default_allows_download_but_not_offline_env(self):
        os.environ.pop("HF_HUB_OFFLINE", None)
        seen = {}
        iat.load_model("small", None, offline=False, factory=lambda t, **kw: seen.update(kw=kw, t=t) or object())
        self.assertFalse(seen["kw"]["local_files_only"])
        self.assertNotIn("download_root", seen["kw"])
        self.assertIsNone(os.environ.get("HF_HUB_OFFLINE"))

    def test_local_model_folder_used_directly(self):
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "model.bin"), "w").close()
            seen = {}
            iat.load_model("base", d, offline=True, factory=lambda t, **kw: seen.update(t=t, kw=kw) or object())
            self.assertEqual(seen["t"], d)
            self.assertNotIn("download_root", seen["kw"])

    def test_missing_library_gives_actionable_error(self):
        with self.assertRaises(iat.ModelUnavailable) as cm:
            def boom(*a, **k):
                raise OSError("no such file hf_hub token=hf_abcdef123456")
            iat.load_model("base", None, offline=True, factory=boom)
        self.assertIn("offline mode", str(cm.exception))

    def test_token_value_masked_in_error(self):
        os.environ["HF_TOKEN"] = "hf_SECRETTOKEN123456"

        def boom(*a, **k):
            raise OSError("401 for token hf_SECRETTOKEN123456")
        with self.assertRaises(iat.ModelUnavailable) as cm:
            iat.load_model("base", None, offline=False, factory=boom)
        self.assertNotIn("SECRETTOKEN", str(cm.exception))

    def test_model_sizes_documented(self):
        self.assertEqual(set(["tiny", "base", "small"]) - set(iat.MODEL_SIZES_MB), set())


class CliTest(unittest.TestCase):
    def test_usage_errors(self):
        with redirect_stderr(io.StringIO()):
            self.assertEqual(iat.main(["https://example.com/a.mp4"]), 2)
            self.assertEqual(iat.main(["/nonexistent/file.mp4"]), 2)
            with tempfile.TemporaryDirectory() as d:
                self.assertEqual(iat.main([tmp_video(d), "--model-dir", os.path.join(iat.REPO_ROOT, "weights")]), 2)

    def test_exit_codes_with_patched_transcriber(self):
        with tempfile.TemporaryDirectory() as d:
            v = tmp_video(d)
            orig, orig_which = iat.Transcriber, iat.shutil.which
            try:
                iat.shutil.which = lambda x: "/usr/bin/" + x
                for status, code in [("ok", 0), ("no_speech", 3), ("silent", 3), ("no_audio", 3), ("failed", 1)]:
                    class T(orig):
                        def transcribe(self, path, _s=status):
                            return self._result(path, _s, None)
                    iat.Transcriber = T
                    out = io.StringIO()
                    with redirect_stdout(out):
                        self.assertEqual(iat.main([v, "--log", os.path.join(d, "l.jsonl"), "--json-out", os.path.join(d, "o.json")]), code)
                    self.assertEqual(json.loads(out.getvalue())["status"], status)
                    self.assertTrue(os.path.exists(os.path.join(d, "o.json")))
            finally:
                iat.Transcriber, iat.shutil.which = orig, orig_which


if __name__ == "__main__":
    unittest.main()
