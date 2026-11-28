#!/usr/bin/env python3
"""insta-audio-transcript: transcribe the audio of a LOCAL video file with open-source Whisper, 100% local.

Usage:
  insta_audio_transcript.py <video-file> [--model base] [--model-dir DIR] [--offline] [--lang auto|fr|en|..] [--text]
  insta_audio_transcript.py <video-file> --json-out out.json

Engine: faster-whisper (CTranslate2, CPU int8, no PyTorch). No API key, no cloud call: NOT the OpenAI Whisper API.
The only network access the tool can ever make is the one-time download of the model weights from Hugging Face on
first use (public repo, anonymous: HF_TOKEN-style variables are removed from the process before loading). After that,
and always with --offline (sets HF_HUB_OFFLINE=1 + local_files_only), inference makes zero network calls.
Weights: --model base|small|tiny|... (downloaded to --model-dir / $JARVIS_WHISPER_DIR / the Hugging Face cache) or a
path to an already downloaded CTranslate2 model folder. Weights are never stored inside the repo (refused).

Input: an existing local file path (a URL, a directory, a missing file, an option-like name is refused).
Audio extraction: ffmpeg on the local file only (`-protocol_whitelist file`), mono 16 kHz WAV in a temp dir, deleted at exit.
Deterministic decoding (temperature 0, no sampling fallback): the same file gives the same transcript.
Caps: --max-mb input size (default 100), --max-seconds audio duration (default 300), one model load, no retry.

Output JSON: status, confidence, reason, language (+ probability), text, timestamped segments, model, durations,
timings, library versions. status: ok | no_audio | silent | no_speech | failed. Anything but a clean ok, or an ok with weak
metrics (language prob < 0.6, mean log-prob < -0.6, mean no-speech prob > 0.4, < 4 words: see confidence_flags), is "incertain": ASR is approximate, never fact.
"no_speech" means audio exists but Whisper+VAD found no speech (music, ambient): reported as is, nothing invented.

Exit codes: 0 ok | 1 failure | 2 usage (bad path, bad option) | 3 nothing to transcribe (no_audio / silent / no_speech).
Deps: docs/jarvis/bin/requirements-audio.txt (+ system ffmpeg). Unit tests need neither the model nor ffmpeg.
"""
import argparse
import array
import datetime
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import wave

import jarvis_web as jw

EXIT_OK, EXIT_ERR, EXIT_USAGE, EXIT_NOTHING = 0, 1, 2, 3
DEFAULT_MODEL = "base"
DEFAULT_MAX_MB, DEFAULT_MAX_SECONDS = 100.0, 300.0
SILENCE_PEAK_DBFS = -55.0
MODEL_SIZES_MB = {"tiny": 75, "base": 145, "small": 485, "medium": 1500, "large-v3": 3100}  # int8/fp16 CTranslate2 weights, approximate
TOKEN_ENV = ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HUGGINGFACE_TOKEN")
URL_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*://")
REPO_ROOT = os.path.realpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".."))


class UsageError(Exception):
    pass


class ModelUnavailable(Exception):
    pass


# ---------- input validation ----------
def validate_input_path(path, max_mb=DEFAULT_MAX_MB):
    """-> absolute real path of an existing regular local file within the size cap. UsageError otherwise."""
    raw = path or ""
    if not raw or "\x00" in raw or "\n" in raw:
        raise UsageError("empty or invalid path")
    if URL_RE.match(raw) or raw.startswith(("//", "\\\\")):
        raise UsageError("a local file path is required, not a URL")
    p = os.path.realpath(os.path.abspath(raw))  # absolute: a leading '-' can never be read as an ffmpeg option
    if not os.path.exists(p):
        raise UsageError("file not found")
    if not os.path.isfile(p):
        raise UsageError("not a regular file")
    size = os.path.getsize(p)
    if size == 0:
        raise UsageError("empty file")
    if size > max_mb * 1024 * 1024:
        raise UsageError(f"file too large: {size / 1048576:.1f} MB > cap {max_mb} MB")
    return p


def validate_model_dir(model_dir):
    """Weights must stay outside the repo."""
    if not model_dir:
        return None
    p = os.path.realpath(os.path.abspath(os.path.expanduser(model_dir)))
    if p == REPO_ROOT or p.startswith(REPO_ROOT + os.sep):
        raise UsageError("model dir must be outside the repository (weights are never committed)")
    return p


# ---------- audio ----------
def build_ffmpeg_cmd(src, dst, max_seconds):
    return ["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-protocol_whitelist", "file", "-i", src, "-vn", "-sn", "-dn",
            "-ac", "1", "-ar", "16000", "-t", f"{max_seconds:g}", "-f", "wav", dst]


def run_cmd(cmd, timeout):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)


def probe_media(src, run=run_cmd):
    """-> dict(has_audio, duration). ffprobe on the local file; raises RuntimeError if it cannot read it."""
    try:
        r = run(["ffprobe", "-v", "error", "-protocol_whitelist", "file", "-show_entries", "stream=codec_type", "-show_entries", "format=duration",
                 "-of", "json", src], 30)
        d = json.loads(r.stdout or "{}")
    except (OSError, ValueError, subprocess.SubprocessError) as e:
        raise RuntimeError(f"ffprobe failed: {jw.mask(e)}")
    if not d.get("format"):
        raise RuntimeError("ffprobe could not read the file as media")
    try:
        dur = float(d["format"].get("duration"))
    except (TypeError, ValueError):
        dur = None
    return {"has_audio": any(s.get("codec_type") == "audio" for s in d.get("streams", [])), "duration": dur}


def wav_levels(path, max_samples=400000):
    """-> (peak_dbfs, rms_dbfs, seconds) from a 16-bit mono WAV, strided sampling (stdlib only)."""
    with wave.open(path, "rb") as w:
        n, rate, width = w.getnframes(), w.getframerate(), w.getsampwidth()
        raw = w.readframes(n)
    if width != 2 or n == 0:
        return -120.0, -120.0, n / float(rate or 1)
    a = array.array("h")
    a.frombytes(raw[: n * 2])
    step = max(1, len(a) // max_samples)
    s = a[::step]
    peak = max((abs(x) for x in s), default=0)
    rms = math.sqrt(sum(x * x for x in s) / max(1, len(s)))
    db = lambda v: 20 * math.log10(v / 32768.0) if v > 0 else -120.0  # noqa: E731
    return db(peak), db(rms), n / float(rate)


def load_wav_float32(path):
    """16 kHz mono WAV -> float32 numpy array in [-1, 1] (faster-whisper accepts arrays: no PyAV decoding involved)."""
    import numpy as np
    with wave.open(path, "rb") as w:
        raw = w.readframes(w.getnframes())
    return np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0


def fmt_ts(sec):
    sec = max(0.0, float(sec))
    return f"{int(sec // 60):02d}:{sec % 60:04.1f}"


def format_text(segments):
    return "\n".join(f"[{fmt_ts(s['start'])} -> {fmt_ts(s['end'])}] {s['text']}" for s in segments)


def confidence_flags(language_probability, segments, text):
    """Reasons for doubt, from Whisper's own metrics. Empty list = 'probable'. Thresholds: language prob < 0.6, mean avg_logprob < -0.6
    (garbled/music), mean no_speech_prob > 0.4 (probably not speech), fewer than 4 words."""
    flags = []
    lp = [s["avg_logprob"] for s in segments if s.get("avg_logprob") is not None]
    ns = [s["no_speech_prob"] for s in segments if s.get("no_speech_prob") is not None]
    if language_probability is not None and language_probability < 0.6:
        flags.append("low_language_probability")
    if lp and sum(lp) / len(lp) < -0.6:
        flags.append("low_avg_logprob")
    if ns and sum(ns) / len(ns) > 0.4:
        flags.append("high_no_speech_prob")
    if len(text.split()) < 4:
        flags.append("very_short_text")
    return flags


def confidence_for(status, language_probability, segments, text):
    if status != "ok":
        return "incertain"
    return "incertain" if confidence_flags(language_probability, segments, text) else "probable"


# ---------- model ----------
def load_model(name, model_dir=None, offline=False, device="cpu", compute_type="int8", threads=0, factory=None):
    """Create the faster-whisper model. Tokens are stripped from the environment first (anonymous download only).
    offline=True: HF_HUB_OFFLINE=1 + local_files_only (any missing weight is an error, never a download)."""
    tokens = [v for v in (os.environ.pop(k, None) for k in TOKEN_ENV) if v]
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    if offline:
        os.environ["HF_HUB_OFFLINE"] = "1"
    if factory is None:
        try:
            from faster_whisper import WhisperModel as factory
        except ImportError as e:
            raise ModelUnavailable(f"faster-whisper not installed (pip install -r docs/jarvis/bin/requirements-audio.txt): {e}")
    kw = {"device": device, "compute_type": compute_type, "cpu_threads": threads or min(4, os.cpu_count() or 1), "local_files_only": bool(offline)}
    target = name
    if model_dir and os.path.exists(os.path.join(model_dir, "model.bin")):
        target = model_dir  # model_dir is itself a converted model folder
    elif os.path.isdir(name):
        target = os.path.realpath(name)
    elif model_dir:
        kw["download_root"] = model_dir
    try:
        return factory(target, **kw)
    except Exception as e:  # noqa: BLE001 - hub/ct2 raise many types
        hint = " (offline mode: weights not present locally)" if offline else ""
        raise ModelUnavailable(f"cannot load model {name!r}{hint}: {jw.mask(e, extra=tokens)}"[:400])


class Transcriber:
    """Loads the model once (lazily) and transcribes local video/audio files. Never raises for media problems: returns a status."""

    def __init__(self, model=DEFAULT_MODEL, model_dir=None, offline=False, lang=None, max_seconds=DEFAULT_MAX_SECONDS, max_mb=DEFAULT_MAX_MB,
                 device="cpu", compute_type="int8", beam_size=1, threads=0, vad=True, model_factory=None, run=run_cmd, log=None, loader=None):
        self.model_name, self.model_dir, self.offline, self.lang = model, validate_model_dir(model_dir or os.environ.get("JARVIS_WHISPER_DIR")), offline, (
            None if (lang or "auto") == "auto" else lang)
        self.max_seconds, self.max_mb, self.device, self.compute_type = max_seconds, max_mb, device, compute_type
        self.beam_size, self.threads, self.vad, self.factory, self.run, self.log = beam_size, threads, vad, model_factory, run, jw.log_path(log)
        self._model, self.load_seconds, self.loader = None, 0.0, loader or load_wav_float32

    def _meta(self):
        v = {}
        for mod in ("faster_whisper", "ctranslate2"):
            try:
                m = __import__(mod)
                v[mod] = getattr(m, "__version__", None)
            except ImportError:
                v[mod] = None
        return {"name": self.model_name, "approx_weights_mb": MODEL_SIZES_MB.get(self.model_name), "device": self.device,
                "compute_type": self.compute_type, "beam_size": self.beam_size, "vad_filter": self.vad, "offline": self.offline,
                "engine": "faster-whisper (local, no API)", "versions": v}

    def _result(self, path, status, reason=None, **kw):
        r = {"status": status, "confidence": "incertain", "reason": reason, "file": os.path.basename(path or ""), "language": None,
             "language_probability": None, "text": "", "segments": [], "audio_seconds": None, "model": self._meta(),
             "timings": {"extract_s": 0.0, "load_s": 0.0, "transcribe_s": 0.0, "total_s": 0.0, "realtime_factor": None},
             "generated_at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
             "note": "local ASR output is approximate: treat as uncertain, never as a verbatim quote"}
        r.update(kw)
        return r

    def transcribe(self, path):
        t_all = time.time()
        try:
            src = validate_input_path(path, self.max_mb)
        except UsageError as e:
            return self._result(path, "failed", f"invalid input: {e}", usage_error=True)
        try:
            info = probe_media(src, self.run)
        except RuntimeError as e:
            return self._result(src, "failed", str(e))
        if not info["has_audio"]:
            return self._finish(self._result(src, "no_audio", "the file has no audio stream", audio_seconds=0.0), t_all)
        if info["duration"] and info["duration"] > self.max_seconds:
            return self._finish(self._result(src, "failed", f"audio too long: {info['duration']:.0f}s > cap {self.max_seconds:g}s (use --max-seconds)",
                                             audio_seconds=info["duration"]), t_all)
        with tempfile.TemporaryDirectory() as td:
            wav = os.path.join(td, "a.wav")
            t0 = time.time()
            try:
                r = self.run(build_ffmpeg_cmd(src, wav, self.max_seconds), 120)
            except (OSError, subprocess.SubprocessError) as e:
                return self._finish(self._result(src, "failed", f"ffmpeg failed: {jw.mask(e)}"), t_all)
            extract_s = time.time() - t0
            if getattr(r, "returncode", 0) != 0 or not os.path.exists(wav) or os.path.getsize(wav) < 100:
                return self._finish(self._result(src, "failed", "ffmpeg could not extract audio: " + (getattr(r, "stderr", "") or "")[:160]), t_all)
            try:
                peak, rms, secs = wav_levels(wav)
            except (wave.Error, OSError, EOFError) as e:
                return self._finish(self._result(src, "failed", f"unreadable extracted audio: {jw.mask(e)}"), t_all)
            base = dict(audio_seconds=round(secs, 2), audio_peak_dbfs=round(peak, 1), audio_rms_dbfs=round(rms, 1))
            if peak < SILENCE_PEAK_DBFS:
                res = self._result(src, "silent", f"audio is silent (peak {peak:.1f} dBFS)", **base)
                res["timings"]["extract_s"] = round(extract_s, 2)
                return self._finish(res, t_all)
            try:
                if self._model is None:
                    t1 = time.time()
                    self._model = load_model(self.model_name, self.model_dir, self.offline, self.device, self.compute_type, self.threads, self.factory)
                    self.load_seconds = time.time() - t1
            except ModelUnavailable as e:
                return self._finish(self._result(src, "failed", str(e), **base), t_all)
            t2 = time.time()
            try:
                seg_iter, tinfo = self._model.transcribe(self.loader(wav), language=self.lang, beam_size=self.beam_size, vad_filter=self.vad,
                                                         condition_on_previous_text=False, word_timestamps=False, temperature=[0.0])
                segs = [{"start": round(float(s.start), 2), "end": round(float(s.end), 2), "text": s.text.strip(),
                         "avg_logprob": round(float(s.avg_logprob), 3) if getattr(s, "avg_logprob", None) is not None else None,
                         "no_speech_prob": round(float(s.no_speech_prob), 3) if getattr(s, "no_speech_prob", None) is not None else None}
                        for s in seg_iter if s.text.strip()]
            except Exception as e:  # noqa: BLE001
                return self._finish(self._result(src, "failed", f"transcription error: {jw.mask(e)}"[:300], **base), t_all)
            transcribe_s = time.time() - t2
        text = " ".join(s["text"] for s in segs).strip()
        lang = getattr(tinfo, "language", None)
        lprob = round(float(getattr(tinfo, "language_probability", 0) or 0), 3) if lang else None
        status = "ok" if text else "no_speech"
        res = self._result(src, status, None if text else "audio present but no speech detected (music/ambient?)", language=lang,
                           language_probability=lprob, text=text, segments=segs, **base)
        res["confidence"] = confidence_for(status, lprob, segs, text)
        res["confidence_flags"] = confidence_flags(lprob, segs, text) if status == "ok" else []
        res["timings"].update(extract_s=round(extract_s, 2), load_s=round(self.load_seconds, 2), transcribe_s=round(transcribe_s, 2))
        res["timings"]["realtime_factor"] = round(transcribe_s / secs, 3) if secs else None
        return self._finish(res, t_all)

    def _finish(self, res, t_all):
        res["timings"]["total_s"] = round(time.time() - t_all, 2)
        jw.log_visit(self.log, "insta_audio_transcript", "local-file", engine="faster-whisper", status=res["status"], file=res["file"],
                     audio_s=res.get("audio_seconds"), model=self.model_name, offline=self.offline, ms=int(res["timings"]["total_s"] * 1000))
        return res


def render_text(r):
    L = [f"{r['file']}: {r['status']} (confiance : {r['confidence']})"]
    if r.get("reason"):
        L.append(f"raison : {r['reason']}")
    if r["status"] in ("ok", "no_speech"):
        L.append(f"langue : {r['language']} ({r['language_probability']})  modèle : {r['model']['name']}  audio : {r['audio_seconds']} s  "
                 f"transcription : {r['timings']['transcribe_s']} s (x{r['timings']['realtime_factor']} temps réel)")
    if r["segments"]:
        L += ["", format_text(r["segments"])]
    return "\n".join(L)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Local Whisper transcript of a local video file (no API, no cloud inference).")
    ap.add_argument("file", help="local video/audio file (not a URL)")
    ap.add_argument("--model", default=DEFAULT_MODEL, help="tiny|base|small|medium|large-v3 or a local model folder (default base)")
    ap.add_argument("--model-dir", default=None, help="where weights live / are downloaded (default $JARVIS_WHISPER_DIR or the Hugging Face cache); never inside the repo")
    ap.add_argument("--offline", action="store_true", help="strict offline: never download weights, zero network")
    ap.add_argument("--lang", default="auto", help="auto (detect) or a language code such as fr, en")
    ap.add_argument("--max-seconds", type=float, default=DEFAULT_MAX_SECONDS)
    ap.add_argument("--max-mb", type=float, default=DEFAULT_MAX_MB)
    ap.add_argument("--beam-size", type=int, default=1, help="1 = greedy (fast, default); 5 = slower, slightly more accurate")
    ap.add_argument("--threads", type=int, default=0, help="CPU threads (default min(4, cores))")
    ap.add_argument("--no-vad", action="store_true", help="disable the voice-activity filter (more hallucinations on music/silence)")
    ap.add_argument("--json-out", default=None, help="also write the JSON result to this file")
    ap.add_argument("--log", default=None, help="JSONL log path (no content)")
    ap.add_argument("--text", action="store_true", help="human-readable output instead of JSON")
    a = ap.parse_args(argv)
    try:
        validate_input_path(a.file, a.max_mb)
        Transcriber(a.model, a.model_dir, a.offline, a.lang, a.max_seconds, a.max_mb, beam_size=a.beam_size, threads=a.threads, vad=not a.no_vad, log=a.log)
    except UsageError as e:
        print(f"usage: {e}", file=sys.stderr)
        return EXIT_USAGE
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        print("error: ffmpeg/ffprobe not found (apt install ffmpeg)", file=sys.stderr)
        return EXIT_ERR
    tr = Transcriber(a.model, a.model_dir, a.offline, a.lang, a.max_seconds, a.max_mb, beam_size=a.beam_size, threads=a.threads, vad=not a.no_vad, log=a.log)
    res = tr.transcribe(a.file)
    if a.json_out:
        with open(a.json_out, "w", encoding="utf-8") as f:
            json.dump(res, f, ensure_ascii=False, indent=2)
            f.write("\n")
    print(render_text(res) if a.text else json.dumps(res, ensure_ascii=False, indent=2))
    return {"ok": EXIT_OK, "no_audio": EXIT_NOTHING, "silent": EXIT_NOTHING, "no_speech": EXIT_NOTHING}.get(res["status"], EXIT_ERR)


if __name__ == "__main__":
    sys.exit(main())
