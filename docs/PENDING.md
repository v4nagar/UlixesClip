# Pending work

What is still open, updated 2026-12-04 (branch `m9/developer-api`). Continue code work without external credentials; provider acceptance will run after the owner configures them.
Owner priority (2026-12-04): defer further Developer API/webhook development and work on editing/media features. Existing implementations are retained.
Put every value in `.env` yourself. Never paste keys into chat or commit them; `pnpm check` refuses commits that contain one.

## Part 1: what you provide

### 1. Stripe (test mode only)
- [ ] `STRIPE_SECRET_KEY`: the test-mode secret key from the Stripe Dashboard (starts `sk_test_`). Live keys are refused.
- [ ] `STRIPE_PRICE_CREATOR`: a **recurring** test-mode Price for the Creator plan (`price_...`).
- [ ] Install the Stripe CLI and run `stripe login`.
- [ ] `STRIPE_WEBHOOK_SECRET`: copy the `whsec_...` value printed by
  `stripe listen --forward-to localhost:4000/v1/webhooks/stripe`.

### 2. YouTube publishing (Google)
- [ ] Create a Google Cloud project and enable **YouTube Data API v3**.
- [ ] Configure the OAuth consent screen (Testing) and add your Google account as a **test user**.
- [ ] Create an OAuth client of type **Web application** with the redirect URI
  `http://localhost:3000/api/v1/social/youtube/callback`.
- [ ] Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_REDIRECT_URI` (the redirect URI above).
- [ ] Make sure that Google account has a YouTube channel. Use a test channel: uploads will be posted to it as **private** videos.
- [ ] `TOKEN_ENCRYPTION_KEY`: generate it with
  `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. Keep a copy: losing it disconnects every channel.

### 3. AI clip suggestions (optional)
- [ ] `ANTHROPIC_API_KEY`, then set `CURATION_MODE=model`. This costs money for each analysed video.

### 4. Real media (needs no credentials)
- [ ] English speech recordings of real people (a few minutes each), with correct reference transcripts.
- [ ] Hindi and Hinglish recordings, with reference transcripts.
- [ ] Talking-head videos (one person on camera, and ideally a two-person interview).
- [ ] Use only recordings you have the right to use.

### 5. Docker (optional, for deployment)
- [ ] A machine with Docker installed, to build and run `infra/docker` for the first time.

## Part 2: what I run once Part 1 is ready

| # | Task | Closes |
|---|---|---|
| 1 | Stripe test-mode run: checkout, paid invoice → credits granted, customer portal, cancel, replayed or out-of-order webhooks, reconcile. Evidence goes in `docs/evidence/m7` | M7 gate (billing), PAY-01 sandbox |
| 2 | YouTube run: connect the channel, approval, scheduled private upload, status check, disconnect. Never public | M7 gate (publishing), PUB-01 sandbox |
| 3 | Live AI clip suggestions compared with the baseline on the same videos; prompt-injection check against a live model | AI-01 (model), M2 live curation |
| 4 | Speech accuracy (word error rate) on the real English and Hindi recordings; replace the synthetic numbers in `BENCHMARK.md` | ASR-01 |
| 5 | Face framing checked on the real talking-head videos | framing "experimental" → "working" |
| 6 | First container build and smoke test (checklist in `DEPLOYMENT.md`) | containers "experimental" → "working" |
| 7 | Re-run the M8 gate with all the above; update `BUILD_STATUS.md` and `supported-features.md` | M8 gate, Level B |

## Part 3: not built yet (I can do these without credentials)

M9 advanced modules (Developer API verified; outbound webhooks and split-screen code complete, manual acceptance pending):
- [x] Outbound webhooks implementation: transactional events, signed delivery, retries, destination restrictions, API and Settings controls (2026-12-04).
- [ ] Outbound webhook browser acceptance and real HTTPS receiver test after encryption-key setup; see `docs/outbound-webhooks.md`.
- [x] Split-screen layout implementation: stacked/side-by-side, two source regions, editor controls, undo/redo, previews and exports (2026-12-04).
- [ ] Split-screen browser/real-footage acceptance. Separate-camera sources and automatic speaker tracking are not implemented; see `docs/split-screen-layouts.md`.
- [x] Highlight reel builder: source-range selection, context review, ordered moments, one undoable save, captions and exports (2026-12-04).
- [ ] Highlight reel browser acceptance and human review of chronology/meaning; see `docs/highlight-reels.md`.
- [ ] B-roll and overlays
- [ ] Audio cleanup (noise, loudness)
- [ ] AI edit assistant
- [ ] Dubbing / translated captions
- [ ] Multimodal search, advanced tracking, and editorial export (`docs/SPEC.md` §13)

Other gaps:
- [ ] Email: account verification, password reset, invitations. Testing them for real needs an email provider account.
- [ ] Cloud object storage (S3-compatible). Can be tested locally with MinIO; production needs a cloud account.
- [ ] Other social networks besides YouTube. Each needs its own developer credentials.
- [ ] SSO and two-factor sign-in.
- [ ] Waveform and drag-handle trimming in the editor; more than one crop keyframe per segment.
- [ ] Brand Kit logos, intros and font uploads.
- [ ] Load test with several workers.

Never built: import from a URL. The spec excludes it on purpose (§7).

## Part 4: only people can do these
- [ ] Human review of clip quality, and real users trying the product. The spec says passing tests cannot prove
  customers want it, keep using it or will pay for it.
- [ ] Public deployment: a domain, hosting and live Stripe keys. Your decision; I will not deploy publicly.
