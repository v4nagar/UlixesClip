"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { api, ApiError, getOrg, setOrg, type Me } from "@/lib/api";
import { SessionCtx } from "@/lib/session";


const NAV = [
  { href: "/app/projects", label: "Projects" },
  { href: "/app/studio", label: "Studio" },
  { href: "/app/create", label: "New project" },
  { href: "/app/exports", label: "Exports" },
  { href: "/app/publishing", label: "Publishing" },
  { href: "/app/recipes", label: "Recipes" },
  { href: "/app/brand-kits", label: "Brand kits" },
  { href: "/app/settings", label: "Settings" },
];

export default function AppLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const path = usePathname();
  const [me, setMe] = useState<Me | null>(null);
  const [orgId, setOrgId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const m = await api<Me>("GET", "/v1/me");
      const stored = getOrg();
      const pick = m.workspaces.find((w) => w.id === stored) ?? m.workspaces[0];
      if (pick) setOrg(pick.id);
      setMe(m);
      setOrgId(pick?.id ?? null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) router.replace(`/login?next=${encodeURIComponent(path)}`);
      else setError(e instanceof Error ? e.message : "Failed to load your account.");
    }
  }, [router, path]);

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (error)
    return (
      <main className="auth">
        <div className="card stack">
          <div className="alert bad">{error}</div>
          <button className="btn" onClick={() => (setError(null), load())}>
            Retry
          </button>
        </div>
      </main>
    );
  if (me && me.workspaces.length === 0)
    return (
      <main className="auth">
        <div className="card stack">
          <div className="alert info">You're not a member of any workspace. Ask a workspace admin to add you.</div>
          <button
            className="btn"
            onClick={async () => {
              await api("POST", "/v1/auth/logout").catch(() => {});
              router.replace("/login");
            }}
          >
            Sign out
          </button>
        </div>
      </main>
    );
  if (!me || !orgId) return <main className="auth sub">Loading…</main>;
  const org = me.workspaces.find((w) => w.id === orgId)!;

  return (
    <SessionCtx.Provider value={{ me, org, canEdit: org.role !== "viewer" }}>
      <div className="shell">
        <aside className="side">
          <div className="brand">
            Ulixes<span>Clip</span>
          </div>
          <nav className="nav" aria-label="Main">
            {NAV.map((n) => (
              <Link key={n.href} href={n.href} aria-current={path === n.href ? "page" : undefined}>
                {n.label}
              </Link>
            ))}
          </nav>
          <div className="spacer" />
          {me.workspaces.length > 1 && (
            <label className="hide-sm">
              <span className="hint">Workspace</span>
              <select
                value={orgId}
                onChange={(e) => {
                  setOrg(e.target.value);
                  setOrgId(e.target.value);
                  router.push("/app/projects");
                }}
              >
                {me.workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="sub hide-sm" style={{ fontSize: "0.85rem", padding: "8px 10px" }}>
            {org.name} · {org.role}
            <br />
            {me.user.email}
          </div>
          <button
            className="btn"
            onClick={async () => {
              await api("POST", "/v1/auth/logout").catch(() => {});
              router.replace("/login");
            }}
          >
            Sign out
          </button>
        </aside>
        <main className="main" key={orgId}>
          {children}
        </main>
      </div>
    </SessionCtx.Provider>
  );
}
