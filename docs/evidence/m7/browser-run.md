# M7 browser run (2026-12-03): UI states only, no provider

**This is not sandbox evidence.** No Stripe or Google credentials are configured, so nothing here touched Stripe or YouTube.
The M7 gate still needs the sandbox run listed in [BUILD_STATUS](../../BUILD_STATUS.md) under *External integrations*.

Stack: `pnpm dev:db`, `pnpm db:migrate` (applied `0008_commercial_integrations`), `pnpm dev:api`, `pnpm dev:web`. The
integrations worker was not started. A throwaway owner account and a throwaway editor account were created.

## Unconfigured deployment (real API)

- **Settings → Billing**: a notice says billing is not set up and names `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and
  `STRIPE_PRICE_CREATOR`. The page shows the current plan (Free: 30 min per project, 2 analyses at once) and the plan table
  (Creator: 300 units, 120 min, 4 at once). There is no upgrade button.
- **`?checkout=returned`**: shows "Payment submitted. Your plan changes as soon as Stripe confirms it…". Coming back from
  Checkout grants nothing. The page polls `/v1/billing` and waits for the webhook.
- **Publishing**: a notice says publishing is not set up and names `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and
  `TOKEN_ENCRYPTION_KEY`. There is no Connect button.
- **`?connect=denied`** shows "You declined access at Google; nothing was connected." The query string is then removed from the URL.

## Post list and actions (real API, local UI-only rows)

These rows were added to the dev database for this check only: a social account named "Seeded UI check (not a real channel)",
whose token is a placeholder that cannot open, one READY export, and four posts (APPROVED, DRAFT, UNKNOWN_EXTERNAL_RESULT,
RETRY_WAIT with the final chunk sent). Every action below went through the real API routes.

- **DST**: Schedule… → 2027-11-07 01:30, America/New_York → "That time happens twice on this date…" with two buttons:
  *The earlier one (05:30 UTC)* and *The later one (06:30 UTC)*. Screenshot: [ui-dst-ambiguous.png](ui-dst-ambiguous.png).
  Choosing the later one changed the post to SCHEDULED, shown as "2027-11-07 01:30 America/New_York · 11/7/2027, 12:00:00 PM your time"
  (06:30 UTC in IST). It was canceled afterwards, which also canceled its queued job.
- **Unknown result**: Resolve… explains that the post must be checked on the channel. It offers *It's there*, which needs a
  video link or id, and *It's not there*. Screenshot: [ui-posts.jpg](ui-posts.jpg).
- **Cancel refused once the whole file was sent**: canceling the RETRY_WAIT post returned 409 `publish.may_exist`, and the
  banner reads "The whole video was already sent to YouTube, so it may exist there…". The first try showed the banner
  off-screen at the top, so the page now scrolls to the banner after each action; re-checked.
- **Exports**: READY exports have a *Publish* link to `/app/publishing?export=<id>`, which preselects that export in New post.
- **Members**: editors have a "May approve and schedule posts" checkbox. Ticking it saved `can_publish: true`, confirmed by
  reading `GET /v1/orgs/current/members` again.

## Automated logs

- [pnpm-check.log](pnpm-check.log): build, typecheck, unit tests (API 15, timeline 75, contracts 27, db 1, Python 70).
- [test-db.log](test-db.log): db 6, API integration 37 (8 new M7 tests against local fake providers), Python DB 25.
