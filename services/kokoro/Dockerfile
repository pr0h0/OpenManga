FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 HF_HOME=/cache/huggingface
ARG DEBIAN_MIRROR=http://deb.debian.org
RUN sed -i "s|http://deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
 && apt-get update && apt-get install -y --no-install-recommends espeak-ng libsndfile1 && rm -rf /var/lib/apt/lists/*

WORKDIR /srv
COPY requirements.txt .
# CPU-only torch keeps the image far smaller than the CUDA default.
ARG TORCH_INDEX_URL=https://download.pytorch.org/whl/cpu
ARG PIP_INDEX_URL=https://pypi.org/simple
# Only the spaCy model download (from GitHub) may fail: a failed torch or requirements install fails the build.
RUN pip install --index-url "$TORCH_INDEX_URL" "torch==2.11.0" \
 && pip install --index-url "$PIP_INDEX_URL" -r requirements.txt \
 && (python -m spacy download en_core_web_sm || true)

COPY app.py engine.py ./
RUN useradd -r -u 10001 -m kokoro && mkdir -p /cache && chown -R kokoro /cache /srv
USER kokoro
EXPOSE 8000
# One HTTP process; app.py runs KOKORO_WORKERS model processes on demand, so N segments synthesize at once.
# Keep KOKORO_WORKERS x OMP_NUM_THREADS <= CPU cores (torch already multi-threads inside a request).
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000"]
