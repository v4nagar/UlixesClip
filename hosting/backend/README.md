# Backend server

This complete folder builds independently. It contains API, media worker, shared libraries, fonts/models and database migrations. It contains no frontend or credentials. Install Docker Engine with Compose v2 on your Linux server.

1. Copy `.env.example` to `.env`. Set `POSTGRES_PASSWORD` to a random hex secret, `AUTH_SECRET` to a different random secret (32+ characters), and `APP_ORIGIN` to your frontend HTTPS origin (no trailing slash). Set `BACKEND_BIND_IP` to this server's private IP and `TRUST_PROXY` to your frontend server's private IP. Keep port 4000 restricted to that server. Do not expose Postgres.
2. Build: `docker compose build`
3. Start database and API: `docker compose up -d db api`
4. Download the speech model once: `docker compose run --rm --no-deps worker python -m ulixes_media.models download small`
5. Start everything: `docker compose up -d`
6. Check: `docker compose ps` and `docker compose logs --tail=100 api worker integrations`. Check `http://PRIVATE_BACKEND_IP:4000/health` from the frontend server.

Compose provides the internal database URL and shared storage paths, overriding those settings from the example. API startup applies migrations. The API and media worker must stay together with their shared `data` volume because this project uses local object storage. Models persist in `models`; database persists in `pg`. Never use `docker compose down -v` unless you intend to erase these volumes.

Optional Google/Stripe credentials belong only in this backend `.env`. Google redirect URI is `https://YOUR_FRONTEND_DOMAIN/api/v1/social/youtube/callback`. Set `TOKEN_ENCRYPTION_KEY` to 32 random bytes encoded as base64 for OAuth/outbound webhooks. Existing Stripe code defaults to test keys. Leave integrations blank to use local features first.

For different public servers without a private network, put an HTTPS reverse proxy in front of backend port 4000, restrict access to the frontend server, and use its HTTPS URL in the frontend build. Configure proxy trust for the actual proxy path. Frontend `/api` proxy handles browser cookies; browsers use the frontend origin.

Source updates: replace source files, retain `.env` and named volumes, run `docker compose build` then `docker compose up -d`. Back up database and media before migration-bearing updates. Containers have not been executed on the development machine because Docker is unavailable; verify on the target server before production use.
