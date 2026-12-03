# Benchmark report (M8)

Measured 2026-12-03 on the declared corpus and hardware below. Every number here comes from a run whose raw output
is in [docs/evidence/m8](evidence/m8). Anything not measured is listed as **not yet measured**, never estimated as if
it had been.

## Hardware and stack

| | |
|---|---|
| CPU | Intel Core i5-6300U, 2 cores / 4 threads, 2.4 GHz (2015 laptop) |
| Memory / GPU | 16 GB / none |
| OS | Windows 10 Pro 19045 |
| Stack | One machine: Next.js 16 web (dev server), Fastify API (dev server), **one** Python media worker, embedded PostgreSQL 17, local storage |
| ASR | faster-whisper, CPU, int8, beam size 1 |
| Curation | Baseline (rule-based); no model provider called |

A production server with more cores would be faster; these numbers are a floor for a small machine, not a forecast.

## Corpus

| File | What it is | Provenance |
|---|---|---|
| `three-habits.mp4` | 93.2 s, 1280×720 30 fps test pattern with **synthetic English speech** (Windows TTS), one speaker, no music, no faces | Generated from `fixtures/speech/three-habits.txt` (`pnpm fixtures:speech`); checksums in `fixtures/manifest.json` |
| `three-habits.txt` | Exact reference transcript, 226 words | Original text |

The corpus is easy: clean synthetic speech, no noise, no accents, no crosstalk. It is all the rights-cleared speech the
project has. Accuracy on it is a best case.

## Speech recognition (`pnpm bench:asr` → `bench-asr.json`)

| Model | Load | Transcribe 92.5 s | Real-time factor | WER (226 words) |
|---|---|---|---|---|
| tiny | 1.2 s | 5.8 s | 0.06 | 0.0 % (0 errors) |
| small (default) | 3.6 s | 35.9 s | 0.39 | 1.3 % (2 substitutions, 1 insertion) |

WER is computed after lower-casing and removing punctuation. That `tiny` scores better than `small` here shows the
corpus is too clean to rank models; do not read it as "tiny is more accurate".

## End-to-end pipeline (`pnpm bench` → `bench-system.json`)

One project, through the web proxy, the same calls the UI makes:

| Stage | Time |
|---|---|
| Upload 32 MB (local, multipart) | 0.7 s |
| Validation (probe, proxy, thumbnail; enqueue → done) | 16.5 s |
| Analysis: ASR `small` + baseline curation (enqueue → done) | 42.6 s |
| Project READY including 3 clip previews | 62.8 s (0.67× source duration) |
| Clip preview, ~40 s 1080×1920 clip | 14.3 s average, 19.7 s max |
| Final export, 39.0 s clip, burned captions, 1080×1920 H.264 | 43.5 s (1.12× clip duration); 32.2 s in a later run |

## Capacity (`bench.mjs --projects 3 --distinct` → `bench-system-3projects-distinct.json`)

Three different sources (the fixture cut at 0, 3 and 6 s; 270.6 s of speech in total) submitted at the same moment
to one worker:

| | |
|---|---|
| Projects READY after | 165 s, 184 s, 200 s |
| Analysis jobs | ran one after another (finished 51 s, 54 s and 41 s apart); no transcript reuse |
| Throughput, one worker | **1.35 minutes of source per minute** of wall time, previews included |
| Errors | none |

What that means for planning on this hardware: one worker turns about 80 minutes of source into READY projects per
hour, with nothing else running. Exports share the same worker and take about 1× the clip length each. A one-hour
webinar is ready in about 45 minutes. Several workers on more cores should scale roughly linearly (jobs are claimed with
row locks), but **that is not yet measured**.

Same source, three projects (`bench-system-3projects-same-source.json`): projects 2 and 3 reuse the first transcript
(analysis 7–9 s instead of 42–49 s). This shows the cache working; it is not a capacity figure.

## API latency (reads through the web proxy, same runs)

| Concurrency | p50 | p95 | Errors |
|---|---|---|---|
| 1 | 4–8 ms | 6–22 ms | 0 / 600 |
| 8 | 24–44 ms | 35–218 ms | 0 / 600 |
| 32 | 100–212 ms | 125–334 ms | 0 / 600 |

The worker was busy rendering during part of the first run, which explains its higher tail. Both servers were
development builds; production builds were not load-tested.

## Cost

No cloud provider was used, so there is no measured cloud cost. On this machine the marginal cost is electricity.
Per-unit cost on hosted hardware, model-assisted curation cost per hour of video, and Stripe/YouTube quota costs are
**not yet measured**.

## Not yet measured

| Item | Why | Needs |
|---|---|---|
| WER on real human speech (English) | no licensed recording | a recording with rights and a reference transcript |
| Hindi and Hinglish WER | no recording | the same, in Hindi/Hinglish |
| Clip quality: how many suggestions a person keeps (acceptance rate) | needs real users or raters | a rating session on real videos |
| Time for a person to correct a transcript and finish a clip | needs people | a timed study |
| Automatic framing accuracy on real talking-head footage | no footage | rights-cleared footage with faces |
| Model-assisted curation quality and cost | no API key (deferred by the owner) | `ANTHROPIC_API_KEY` |
| Several workers; GPU ASR; production builds under load | one laptop, no GPU | a server |
| Cloud cost per processed hour | nothing hosted | a hosted deployment |

Passing these benchmarks is evidence of technical readiness only. It says nothing about customer demand, retention or
business potential.
