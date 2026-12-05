"""The model side of the Whisper service: runs in a child process, so the model never loads into the HTTP process."""

import json


def serve(conn, model_name: str, threads: int):
    """Answer (path, language) requests until told to stop (None) or the parent goes away. Each request gets its NDJSON
    lines (see app.py) and then None."""
    model = None
    while True:
        try:
            req = conn.recv()
        except EOFError:
            return
        if req is None:
            return
        path, lang = req
        try:
            from faster_whisper.tokenizer import _LANGUAGE_CODES

            if lang not in _LANGUAGE_CODES:
                lang = None  # detect it
            if model is None:
                from faster_whisper import WhisperModel

                model = WhisperModel(model_name, device="cpu", compute_type="int8", cpu_threads=threads)
            segments, info = model.transcribe(
                path,
                language=lang,
                word_timestamps=True,
                beam_size=1,
                # Long recordings: without this a misheard stretch can repeat itself for minutes.
                condition_on_previous_text=False,
            )
            conn.send(json.dumps({"duration": info.duration, "language": info.language}) + "\n")
            for s in segments:
                words = [[round(w.start, 3), round(w.end, 3), w.word] for w in (s.words or [])]
                conn.send(json.dumps({"words": words, "end": round(s.end, 3)}, ensure_ascii=False) + "\n")
            conn.send(json.dumps({"done": True}) + "\n")
        except Exception as e:
            import logging

            logging.getLogger("whisper").exception("transcription failed")
            # The detail stays in this service's log; the caller (and the user it shows the job to) gets the kind only.
            conn.send(json.dumps({"error": f"{type(e).__name__} (see the whisper service log)"}) + "\n")
        conn.send(None)
