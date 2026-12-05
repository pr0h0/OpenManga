"""The model side of the Kokoro service. Runs only in pool processes, so torch never loads into the HTTP process."""

import io
import os

SAMPLE_RATE = 24000
REPO_ID = os.environ.get("KOKORO_REPO_ID", "hexgrad/Kokoro-82M")
DEVICE = os.environ.get("KOKORO_DEVICE", "cpu")
PRELOAD = [v for v in os.environ.get("KOKORO_PRELOAD_VOICES", "af_heart").split(",") if v]

model = None
pipelines: dict = {}


def _pipeline(lang_code: str):
    from kokoro import KPipeline

    if lang_code not in pipelines:
        pipelines[lang_code] = KPipeline(lang_code=lang_code, repo_id=REPO_ID, model=model)
    return pipelines[lang_code]


def load():
    """Pool initializer: one model copy per process (downloaded into HF_HOME on the very first use)."""
    global model
    from kokoro import KModel

    model = KModel(repo_id=REPO_ID).to(DEVICE).eval()
    for v in PRELOAD:
        _pipeline(v[0])


def synthesize(text: str, voice: str, speed: float) -> tuple[bytes, float] | None:
    """WAV bytes and seconds, or None when the text produced no audio."""
    import numpy as np
    import soundfile as sf

    pipeline = _pipeline(voice[0])
    chunks = [
        np.asarray(audio, dtype=np.float32)
        for _, _, audio in pipeline(text, voice=voice, speed=speed, split_pattern=r"\n+")
        if audio is not None
    ]
    if not chunks:
        return None
    audio = np.concatenate(chunks)
    buf = io.BytesIO()
    sf.write(buf, audio, SAMPLE_RATE, format="WAV", subtype="PCM_16")
    return buf.getvalue(), len(audio) / SAMPLE_RATE
