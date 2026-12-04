# Build and host each server separately

Run `pnpm package:hosting` from the project root. It exports two independent source packages to a fresh timestamped directory under `.data/hosting/`; `.data/hosting/latest.txt` records the location. No existing exports are overwritten. Copy the complete `backend` folder to your backend server and complete its README first; then copy the complete `frontend` folder to your frontend server and follow its README.

Each exported folder has its own Dockerfile, compose.yml, .env.example, README, dependency lockfile and required source files. Neither needs the original checkout or the other folder to build. The backend includes PostgreSQL, API, integrations worker and media worker. The frontend includes only Next.js. Build each separately with `docker compose build`, then start with `docker compose up -d` after configuration/model setup.

The exporter excludes actual `.env` files, installed dependencies, caches, build output, runtime data and Git metadata. It preserves the existing dependency versions. Shared packages are included only in the backend export. Its internal source paths preserve migration/font/schema resolution. Make code changes in the main checkout and export fresh packages; exports are delivery copies, not the source of truth.

Frontend talks to backend over a private network or restricted HTTPS endpoint. The public frontend needs HTTPS and backend APP_ORIGIN must match. Database/media/model volumes remain on the backend server. Source bundles do not include existing database contents, uploaded videos or downloaded speech models; migrate these separately if needed. External credential tests and target-server container verification remain required.
