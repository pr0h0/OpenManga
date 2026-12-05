"""Local Kokoro-82M TTS service. Internal only (Docker network); never exposed publicly.

This process only serves HTTP. The model lives in a pool of KOKORO_WORKERS processes that start on the first request
and stop after KOKORO_IDLE_UNLOAD_SECONDS without one, so an idle service holds no model and no torch runtime.
"""

import logging
import multiprocessing
import os
import threading
import time
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from importlib.metadata import version

from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

import engine

logging.basicConfig(level=logging.INFO, format='{"ts":"%(asctime)s","level":"%(levelname)s","service":"kokoro","msg":"%(message)s"}')
log = logging.getLogger("kokoro")

MAX_CHARS = int(os.environ.get("KOKORO_MAX_CHARS", "5000"))
WORKERS = max(1, int(os.environ.get("KOKORO_WORKERS", "1")))
# 0 keeps the model loaded once it is up.
IDLE_SECONDS = int(os.environ.get("KOKORO_IDLE_UNLOAD_SECONDS", "600"))
MODEL_VERSION = f"kokoro-82m/{version('kokoro')}"

VOICES = [
    ("af_heart", "Heart", "en-us", "female"), ("af_bella", "Bella", "en-us", "female"), ("af_nicole", "Nicole", "en-us", "female"),
    ("af_sarah", "Sarah", "en-us", "female"), ("af_sky", "Sky", "en-us", "female"), ("af_nova", "Nova", "en-us", "female"),
    ("af_river", "River", "en-us", "female"), ("af_jessica", "Jessica", "en-us", "female"), ("af_aoede", "Aoede", "en-us", "female"),
    ("af_kore", "Kore", "en-us", "female"), ("af_alloy", "Alloy", "en-us", "female"),
    ("am_michael", "Michael", "en-us", "male"), ("am_fenrir", "Fenrir", "en-us", "male"), ("am_puck", "Puck", "en-us", "male"),
    ("am_adam", "Adam", "en-us", "male"), ("am_echo", "Echo", "en-us", "male"), ("am_eric", "Eric", "en-us", "male"),
    ("am_liam", "Liam", "en-us", "male"), ("am_onyx", "Onyx", "en-us", "male"),
    ("bf_emma", "Emma", "en-gb", "female"), ("bf_isabella", "Isabella", "en-gb", "female"), ("bf_alice", "Alice", "en-gb", "female"),
    ("bf_lily", "Lily", "en-gb", "female"), ("bm_george", "George", "en-gb", "male"), ("bm_fable", "Fable", "en-gb", "male"),
    ("bm_lewis", "Lewis", "en-gb", "male"), ("bm_daniel", "Daniel", "en-gb", "male"),
    ("ef_dora", "Dora", "es", "female"), ("em_alex", "Alex", "es", "male"),
    ("ff_siwis", "Siwis", "fr-fr", "female"),
    ("if_sara", "Sara", "it", "female"), ("im_nicola", "Nicola", "it", "male"),
    ("pf_dora", "Dora", "pt-br", "female"), ("pm_alex", "Alex", "pt-br", "male"),
    ("hf_alpha", "Alpha", "hi", "female"), ("hm_omega", "Omega", "hi", "male"),
]
VOICE_IDS = {v[0] for v in VOICES}

pool: ProcessPoolExecutor | None = None
inflight = 0
last_used = time.monotonic()
pool_lock = threading.Lock()


def _acquire() -> ProcessPoolExecutor:
    global pool, inflight, last_used
    with pool_lock:
        if pool is None:
            # spawn, not fork: this process has threads, and a forked child would inherit their locks mid-flight.
            pool = ProcessPoolExecutor(WORKERS, mp_context=multiprocessing.get_context("spawn"), initializer=engine.load)
            log.info(f"model pool started ({WORKERS} processes, each loads the model on its first request)")
        inflight += 1
        last_used = time.monotonic()
        return pool


def _release(broken: ProcessPoolExecutor | None = None):
    global pool, inflight, last_used
    with pool_lock:
        inflight -= 1
        last_used = time.monotonic()
        if broken is not None and pool is broken:
            pool = None  # the next request starts a fresh one
    if broken is not None:
        broken.shutdown(wait=False, cancel_futures=True)


def _reaper():
    global pool
    while True:
        time.sleep(15)
        with pool_lock:
            if pool is None or inflight or time.monotonic() - last_used < IDLE_SECONDS:
                continue
            idle, pool = pool, None
        idle.shutdown(wait=True)
        log.info(f"model pool stopped after {IDLE_SECONDS}s idle")


if IDLE_SECONDS > 0:
    threading.Thread(target=_reaper, daemon=True).start()
app = FastAPI(title="Kokoro TTS", docs_url=None, redoc_url=None)


class SynthesizeRequest(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_CHARS)
    voice: str = "af_heart"
    speed: float = Field(default=1.0, ge=0.5, le=2.0)
    format: str = "wav"
    language: str | None = None


@app.get("/health")
def health():
    # Ready while idle too: the model loads on demand, so a request is never refused for it being unloaded.
    loaded = pool is not None
    return JSONResponse({"status": "ready", "detail": "model loaded" if loaded else "idle (model loads on the next request)", "model_version": MODEL_VERSION, "loaded": loaded})


@app.get("/voices")
def voices():
    return {"voices": [{"id": i, "name": n, "language": lang, "gender": g} for i, n, lang, g in VOICES]}


@app.post("/synthesize")
def synthesize(req: SynthesizeRequest):
    if req.voice not in VOICE_IDS:
        raise HTTPException(status_code=422, detail=f"unknown voice {req.voice}")
    if req.format != "wav":
        raise HTTPException(status_code=422, detail="only wav is supported; convert downstream with ffmpeg")
    text = req.text.strip()
    if not text:
        raise HTTPException(status_code=422, detail="empty text")
    t = time.time()
    p = _acquire()
    broken = None
    try:
        out = p.submit(engine.synthesize, text, req.voice, req.speed).result()
    except BrokenProcessPool as e:
        # The model failed to load, or a process died (out of memory). Report it; the next request tries again.
        broken = p
        log.exception("model process failed")
        raise HTTPException(status_code=500, detail="synthesis error: the model process failed (see the kokoro log)") from e
    except Exception as e:
        log.exception("synthesis failed")
        # The detail reaches the user's job error; paths and library internals stay in the log.
        raise HTTPException(status_code=500, detail=f"synthesis error: {type(e).__name__} (see the kokoro log)") from e
    finally:
        _release(broken)
    if out is None:
        raise HTTPException(status_code=422, detail="no audio produced for text")
    data, seconds = out
    log.info(f"synthesized chars={len(text)} voice={req.voice} seconds={seconds:.2f} latency={time.time() - t:.2f}s")
    return Response(content=data, media_type="audio/wav", headers={"x-model-version": MODEL_VERSION, "x-sample-rate": str(engine.SAMPLE_RATE)})
