# Frontend server

This complete folder builds independently. It has no backend source or secrets. Install Docker Engine with Compose v2 on your Linux server.

1. Copy `.env.example` to `.env`.
2. Set `API_INTERNAL_URL` to the backend URL reachable from this container, for example `http://10.0.0.20:4000` (no trailing slash). Do not use localhost for a backend on another server.
3. Build: `docker compose build`
4. Start: `docker compose up -d`
5. Put your server's HTTPS reverse proxy in front of `127.0.0.1:3000`, with your frontend domain. Use the same HTTPS origin as backend `APP_ORIGIN`. Allow upload request sizes above 8 MiB (for example 16 MiB).
6. Check: `docker compose ps` and `docker compose logs --tail=100`. Open your HTTPS domain and test signup, upload, processing and export.

API_INTERNAL_URL is a BUILD setting: after changing it run `docker compose build` and `docker compose up -d` again. All browser API calls use the frontend's `/api` proxy, preserving same-origin cookies. Never copy backend credentials into this folder.

For manual Node hosting: Node 22+ and pnpm 10.34.3; run `pnpm install --frozen-lockfile`, set/export `API_INTERNAL_URL` in your build shell, run `pnpm build`, then `pnpm start`. The `.env` used by Compose is not automatically loaded by this manual build command.

Containers have not been executed on the development machine because Docker is unavailable; verify on the target server before production use.
