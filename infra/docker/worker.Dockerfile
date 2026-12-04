# UNTESTED: written in M8 on a machine without Docker. See docs/DEPLOYMENT.md before relying on it.
# Media worker (probe, ASR, curation, preview, render). Keeps the repo layout: it reads assets/ (fonts, face model)
# and packages/contracts/schemas relative to the repository root.
#   docker build -f infra/docker/worker.Dockerfile -t ulixes-worker .
FROM python:3.13-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY backend/media/pyproject.toml backend/media/
COPY backend/media/ulixes_media backend/media/ulixes_media
RUN pip install --no-cache-dir ./backend/media
# Installed non-editable, so point the package back at the repo layout copied below.
COPY assets assets
COPY packages/contracts/schemas packages/contracts/schemas
COPY packages/contracts/fixtures packages/contracts/fixtures
ENV PYTHONPATH=/app/backend/media ASR_MODELS_DIR=/models PYTHONUNBUFFERED=1
RUN useradd --create-home --uid 1000 worker && mkdir -p /data /models && chown worker:worker /data /models
USER worker
# Models are not baked in: mount a volume at /models and run `python -m ulixes_media.models download small` once.
CMD ["python", "-m", "ulixes_media.worker"]
