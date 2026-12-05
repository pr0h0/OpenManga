"""Local speech recognition with word timings (faster-whisper on CPU), for matching recorded narration to its text.

This process only serves HTTP. The model runs in one child process that starts on the first request and stops after
WHISPER_IDLE_UNLOAD_SECONDS without one, so an idle service holds no model.
"""

import asyncio
import json
import logging
import multiprocessing
import os
import queue
import tempfile
import threading
import time

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, StreamingResponse

import engine

MODEL = os.environ.get("WHISPER_MODEL", "large-v3-turbo")
# 0 = every core. Measured on 8 cores: large-v3-turbo int8 transcribes at ~0.55x real time.
THREADS = int(os.environ.get("WHISPER_THREADS", "0"))
MAX_UPLOAD_BYTES = int(os.environ.get("WHISPER_MAX_UPLOAD_MB", "2048")) * 1024 * 1024

# 0 keeps the model loaded once it is up.
IDLE_SECONDS = int(os.environ.get("WHISPER_IDLE_UNLOAD_SECONDS", "300"))

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("whisper")
# A transcription uses every thread; two at once would each run at half speed, so requests take turns.
busy = threading.Lock()
child = None  # (process, connection) while the model process runs
last_used = time.monotonic()


def _child():
    """The model process, started if needed. Call with `busy` held."""
    global child
    if child is None or not child[0].is_alive():
        # A process that died between requests (out of memory?) is reaped and its pipe closed first.
        _stop_child()
        # spawn, not fork: this process has threads, and a forked child would inherit their locks mid-flight.
        ctx = multiprocessing.get_context("spawn")
        conn, theirs = ctx.Pipe()
        proc = ctx.Process(target=engine.serve, args=(theirs, MODEL, THREADS), daemon=True)
        proc.start()
        theirs.close()
        child = (proc, conn)
        log.info("model process started (the model loads on its first transcription)")
    return child


def _stop_child(kill: bool = False):
    """Stop the model process: politely between transcriptions, or with `kill` mid-transcription (the only way to
    interrupt one)."""
    global child
    if child is None:
        return
    proc, conn = child
    child = None
    if not kill:
        try:
            conn.send(None)
        except OSError:
            pass
        proc.join(10)
    if proc.is_alive():
        proc.kill()
    proc.join()
    conn.close()


def _reaper():
    while True:
        time.sleep(15)
        # Skip the round while a transcription runs; it refreshes last_used when it ends.
        if child is None or not busy.acquire(blocking=False):
            continue
        try:
            if child is not None and time.monotonic() - last_used >= IDLE_SECONDS:
                _stop_child()
                log.info(f"model process stopped after {IDLE_SECONDS}s idle")
        finally:
            busy.release()


if IDLE_SECONDS > 0:
    threading.Thread(target=_reaper, daemon=True).start()
app = FastAPI(title="Whisper STT", docs_url=None, redoc_url=None)


def _run(path: str, lang: str | None, out: queue.Queue, gone: threading.Event):
    global last_used
    try:
        with busy:
            if gone.is_set():
                # The caller left while this request waited its turn: nothing to start.
                log.info("transcription skipped: the caller went away before its turn")
                return
            t = time.time()
            _, conn = _child()
            try:
                conn.send((path, lang))
                while True:
                    if gone.is_set():
                        # The caller went away: stop the work rather than hold the lock until it ends.
                        _stop_child(kill=True)
                        log.info(f"transcription abandoned by the caller after {time.time() - t:.0f}s")
                        break
                    if not conn.poll(1):
                        continue
                    if (line := conn.recv()) is None:
                        log.info(f"transcription finished in {time.time() - t:.0f}s")
                        break
                    out.put(line)
            except (EOFError, OSError):
                # The model process died (out of memory?); the next request starts a new one.
                _stop_child()
                log.exception("model process failed")
                out.put(json.dumps({"error": "the model process failed (see the whisper service log)"}) + "\n")
            finally:
                last_used = time.monotonic()
    finally:
        os.unlink(path)
        out.put(None)


@app.get("/health")
def health():
    # Ready while idle too: the model loads on demand, so a request is never refused for it being unloaded.
    current = child  # one read: another thread may replace or clear it meanwhile
    loaded = current is not None and current[0].is_alive()
    return JSONResponse({"status": "ready", "detail": "model loaded" if loaded else "idle (model loads on the next request)", "model": MODEL, "loaded": loaded})


@app.post("/transcribe")
async def transcribe(request: Request, language: str | None = None):
    """
    The request body is the audio file (any format ffmpeg reads). The answer is NDJSON, one line per recognised
    stretch as it is transcribed: {"words": [[start, end, word], ...], "end": seconds}, after a first line
    {"duration", "language"} and before a last line {"done": true}; a line {"error"} ends it on failure.
    """
    lang = (language or "").split("-")[0].lower() or None
    fd, path = tempfile.mkstemp(dir="/tmp/uploads", suffix=".audio")
    size = 0
    try:
        with os.fdopen(fd, "wb") as f:
            async for chunk in request.stream():
                size += len(chunk)
                if size > MAX_UPLOAD_BYTES:
                    os.unlink(path)
                    return JSONResponse({"error": "Audio file too large"}, status_code=413)
                f.write(chunk)
    except Exception:
        os.unlink(path)
        raise

    # A thread owns the transcription (and the lock) and hands its lines over a queue. When the caller goes away the
    # stream is cancelled, and `gone` tells the thread to stop the transcription and give the lock back.
    out: queue.Queue = queue.Queue()
    gone = threading.Event()
    threading.Thread(target=_run, args=(path, lang, out, gone), daemon=True).start()

    async def lines():
        try:
            while (line := await asyncio.to_thread(out.get)) is not None:
                yield line
        finally:
            gone.set()

    return StreamingResponse(lines(), media_type="application/x-ndjson")
