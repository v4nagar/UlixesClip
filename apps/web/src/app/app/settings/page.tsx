"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError, fmtDuration, setOrg } from "@/lib/api";
import { useSession } from "@/lib/session";

type Role = "owner" | "admin" | "editor" | "viewer";
interface Org {
  id: string;
  name: string;
  role: Role;
  settings: { viewer_downloads: boolean };
}
interface Member {
  id: string;
  email: string;
  display_name: string;
  role: Role;
  can_publish: boolean;
  created_at: string;
}
interface Usage {
  policy: { version: string; description: string; starter_units: number };
  available: number;
  reserved: number;
  consumed: number;
  grants: Array<{ id: string; quantity: number; remaining: number; expires_at: string; expired: boolean; policy_version: string; note: string | null; created_at: string }>;
  history: Array<{ id: string; quantity: number; state: "reserved" | "settled" | "released"; created_at: string; resolved_at: string | null; project_title: string | null; resource_id: string; duration_us: number | null }>;
}

const ROLE_HELP: Record<Role, string> = {
  owner: "Everything, including ownership",
  admin: "Manage members and settings",
  editor: "Upload, process, edit and export",
  viewer: "View projects and clips",
};
const RANK: Record<Role, number> = { viewer: 0, editor: 1, admin: 2, owner: 3 };
interface Billing {
  configured: boolean;
  mode: string;
  plans: Array<{ id: string; name: string; purchasable: boolean; period_units: number; max_source_minutes: number; analyze_concurrency: number }>;
  free: { max_source_minutes: number; analyze_concurrency: number };
  entitlements: { plan: string; max_source_minutes: number; analyze_concurrency: number; version: number };
  subscriptions: Array<{ id_suffix: string; status: string; plan_id: string | null; current_period_end: string | null; cancel_at_period_end: boolean; reconciled_at: string }>;
  has_customer: boolean;
}
type Tab = "workspace" | "members" | "usage" | "billing";
const TABS: Tab[] = ["workspace", "members", "usage", "billing"];

const STATE_LABEL = { reserved: "Reserved", settled: "Charged", released: "Returned" } as const;

export default function SettingsPage() {
  const { me, org: sessionOrg } = useSession();
  const [tab, setTab] = useState<Tab>("workspace");
  const [org, setOrgState] = useState<Org | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get("tab");
    if (t && (TABS as string[]).includes(t)) setTab(t as Tab);
    api<Org>("GET", "/v1/orgs/current")
      .then(setOrgState)
      .catch((e) => setError(e instanceof ApiError ? e.message : "Failed to load workspace."));
  }, []);

  const isAdmin = RANK[sessionOrg.role] >= RANK.admin;
  return (
    <div className="stack" style={{ maxWidth: 960 }}>
      <div>
        <h1>Settings</h1>
        <p className="sub">
          {sessionOrg.name} · you are {sessionOrg.role}
        </p>
      </div>
      <div className="tabs" role="tablist" style={{ maxWidth: 560 }}>
        {TABS.map((t) => (
          <button key={t} className="btn" role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
            {t[0]!.toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>
      {error && <div className="alert bad">{error}</div>}
      {tab === "workspace" && org && <WorkspaceTab org={org} isAdmin={isAdmin} onSaved={setOrgState} />}
      {tab === "members" && <MembersTab myId={me.user.id} myRole={sessionOrg.role} />}
      {tab === "usage" && <UsageTab />}
      {tab === "billing" && <BillingTab isOwner={sessionOrg.role === "owner"} />}
    </div>
  );
}

function WorkspaceTab({ org, isAdmin, onSaved }: { org: Org; isAdmin: boolean; onSaved: (o: Org) => void }) {
  const [name, setName] = useState(org.name);
  const [viewerDownloads, setViewerDownloads] = useState(org.settings.viewer_downloads);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const dirty = name.trim() !== org.name || viewerDownloads !== org.settings.viewer_downloads;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setMsg(null);
    try {
      const o = await api<Org>("PATCH", "/v1/orgs/current", { name: name.trim(), viewer_downloads: viewerDownloads });
      onSaved(o);
      setMsg({ ok: true, text: o.name !== org.name ? "Saved. Reload to see the new name in the sidebar." : "Saved." });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof ApiError ? err.message : "Save failed." });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="card stack" onSubmit={save}>
      <h2>Workspace</h2>
      <label>
        Name
        <input required maxLength={120} value={name} disabled={!isAdmin} onChange={(e) => setName(e.target.value)} />
      </label>
      <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0, gap: 6 }}>
        <legend style={{ fontWeight: 600, fontSize: "0.9rem", marginBottom: 6 }}>Viewer downloads</legend>
        <label className="row" style={{ gap: 8, fontWeight: 400 }}>
          <input type="checkbox" checked={viewerDownloads} disabled={!isAdmin} onChange={(e) => setViewerDownloads(e.target.checked)} />
          Viewers may download finished exports
        </label>
        <p className="sub" style={{ margin: 0 }}>
          Currently: <strong>{org.settings.viewer_downloads ? "viewers can download" : "viewers can see exports but not download them"}</strong>. Editors and above can always
          download.
        </p>
      </fieldset>
      {!isAdmin && <div className="alert info">Only owners and admins can change workspace settings.</div>}
      {msg && <div className={`alert ${msg.ok ? "info" : "bad"}`}>{msg.text}</div>}
      {isAdmin && (
        <div className="row">
          <button className="btn primary" disabled={saving || !dirty || !name.trim()}>
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      )}
    </form>
  );
}

function MembersTab({ myId, myRole }: { myId: string; myRole: Role }) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("editor");
  const [busy, setBusy] = useState(false);
  const isAdmin = RANK[myRole] >= RANK.admin;
  const assignable = (["viewer", "editor", "admin", "owner"] as Role[]).filter((r) => r !== "owner" || myRole === "owner");

  const load = useCallback(async () => {
    try {
      setMembers((await api<{ members: Member[] }>("GET", "/v1/orgs/current/members")).members);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to load members.");
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed.");
    } finally {
      setBusy(false);
    }
  }

  async function leave() {
    if (!confirm("Leave this workspace? You will lose access to its projects.")) return;
    setBusy(true);
    setError(null);
    try {
      await api("DELETE", `/v1/orgs/current/members/${myId}`);
      setOrg("");
      window.location.assign("/app/projects");
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed.");
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      {isAdmin && (
        <form
          className="card stack"
          onSubmit={(e) => {
            e.preventDefault();
            run(async () => {
              await api("POST", "/v1/orgs/current/members", { email: email.trim(), role });
              setEmail("");
            });
          }}
        >
          <h2>Add a member</h2>
          <p className="sub" style={{ margin: 0 }}>
            The person needs an UlixesClip account already. Email invitations aren't available yet.
          </p>
          <div className="row" style={{ alignItems: "end" }}>
            <label style={{ flex: "2 1 220px" }}>
              Email
              <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
            <label style={{ flex: "1 1 140px" }}>
              Role
              <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
                {assignable.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>
            <button className="btn primary" disabled={busy || !email.trim()}>
              Add
            </button>
          </div>
        </form>
      )}
      {error && (
        <div className="alert bad" role="alert">
          {error}
        </div>
      )}
      <div className="card" style={{ padding: 0, overflowX: "auto" }}>
        <table className="table">
          <thead>
            <tr>
              <th>Member</th>
              <th>Role</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(members ?? []).map((m) => {
              const self = m.id === myId;
              // Admins manage everyone except owners; only owners change ownership.
              const canManage = isAdmin && !self && (m.role !== "owner" || myRole === "owner");
              return (
                <tr key={m.id}>
                  <td style={{ overflowWrap: "anywhere" }}>
                    {m.display_name || m.email}
                    {self && <span className="badge" style={{ marginLeft: 6 }}>you</span>}
                    <div className="sub" style={{ fontSize: "0.85rem" }}>
                      {m.email}
                    </div>
                  </td>
                  <td>
                    {canManage ? (
                      <select
                        aria-label={`Role for ${m.email}`}
                        value={m.role}
                        disabled={busy}
                        onChange={(e) => run(() => api("PATCH", `/v1/orgs/current/members/${m.id}`, { role: e.target.value }))}
                      >
                        {assignable.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span title={ROLE_HELP[m.role]}>{m.role}</span>
                    )}
                    <div className="sub" style={{ fontSize: "0.8rem" }}>
                      {ROLE_HELP[m.role]}
                    </div>
                    {m.role === "editor" && (
                      <label className="row" style={{ gap: 6, fontWeight: 400, fontSize: "0.85rem", marginTop: 4 }}>
                        <input
                          type="checkbox"
                          checked={m.can_publish}
                          disabled={!canManage || busy}
                          onChange={(e) => run(() => api("PATCH", `/v1/orgs/current/members/${m.id}`, { can_publish: e.target.checked }))}
                        />
                        May approve and schedule posts
                      </label>
                    )}
                  </td>
                  <td style={{ textAlign: "right" }}>
                    {self ? (
                      <button className="btn danger small" disabled={busy} onClick={leave}>
                        Leave
                      </button>
                    ) : (
                      canManage && (
                        <button
                          className="btn danger small"
                          disabled={busy}
                          onClick={() => confirm(`Remove ${m.email} from this workspace?`) && run(() => api("DELETE", `/v1/orgs/current/members/${m.id}`))}
                        >
                          Remove
                        </button>
                      )
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!members && !error && (
          <p className="sub" style={{ padding: 16 }}>
            Loading…
          </p>
        )}
      </div>
      <p className="sub">A workspace always keeps at least one owner. Admins can manage members but can't add, change or remove owners.</p>
    </div>
  );
}

function UsageTab() {
  const [u, setU] = useState<Usage | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<Usage>("GET", "/v1/usage")
      .then(setU)
      .catch((e) => setError(e instanceof ApiError ? e.message : "Failed to load usage."));
  }, []);
  if (error) return <div className="alert bad">{error}</div>;
  if (!u) return <p className="sub">Loading…</p>;
  const live = u.grants.filter((g) => !g.expired && g.remaining > 0);
  return (
    <div className="stack">
      <section className="card stack">
        <h2>Processing units</h2>
        <div className="stat-grid">
          <div className="stat">
            <span className="sub">Available</span>
            <strong>{u.available}</strong>
          </div>
          <div className="stat">
            <span className="sub">Reserved (processing)</span>
            <strong>{u.reserved}</strong>
          </div>
          <div className="stat">
            <span className="sub">Used so far</span>
            <strong>{u.consumed}</strong>
          </div>
        </div>
        <p className="sub" style={{ margin: 0 }}>
          {u.policy.description} <span style={{ fontSize: "0.8rem" }}>(policy {u.policy.version})</span>
        </p>
        {live[0] && (
          <p className="sub" style={{ margin: 0 }}>
            Next expiry: {live[0].remaining} unit{live[0].remaining === 1 ? "" : "s"} on {new Date(live[0].expires_at).toLocaleDateString()}. Units that expire soonest are used
            first.
          </p>
        )}
      </section>

      <section className="card stack" style={{ padding: 0 }}>
        <h2 style={{ padding: "16px 16px 0" }}>Grants</h2>
        <div style={{ overflowX: "auto" }}>
          <table className="table">
            <thead>
              <tr>
                <th>Source</th>
                <th>Units</th>
                <th>Remaining</th>
                <th>Expires</th>
              </tr>
            </thead>
            <tbody>
              {u.grants.map((g) => (
                <tr key={g.id}>
                  <td>{g.note ?? g.policy_version}</td>
                  <td>{g.quantity}</td>
                  <td>{g.expired ? <span className="badge">expired</span> : g.remaining}</td>
                  <td className="sub">{new Date(g.expires_at).toLocaleDateString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card stack" style={{ padding: 0 }}>
        <h2 style={{ padding: "16px 16px 0" }}>History</h2>
        {u.history.length === 0 ? (
          <div className="empty">No processing yet.</div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Project</th>
                  <th>Length</th>
                  <th>Units</th>
                  <th>Status</th>
                  <th>When</th>
                </tr>
              </thead>
              <tbody>
                {u.history.map((h) => (
                  <tr key={h.id}>
                    <td style={{ overflowWrap: "anywhere" }}>
                      {h.project_title ? <a href={`/app/projects/${h.resource_id}`}>{h.project_title}</a> : <span className="sub">Deleted project</span>}
                    </td>
                    <td>{fmtDuration(h.duration_us)}</td>
                    <td>{h.quantity}</td>
                    <td>
                      <span className={h.state === "settled" ? "badge ok" : h.state === "reserved" ? "badge run" : "badge"}>{STATE_LABEL[h.state]}</span>
                    </td>
                    <td className="sub">{new Date(h.resolved_at ?? h.created_at).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function BillingTab({ isOwner }: { isOwner: boolean }) {
  const [b, setB] = useState<Billing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checkout, setCheckout] = useState<string | null>(null);
  const [waited, setWaited] = useState(0);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setB(await api<Billing>("GET", "/v1/billing"));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to load billing.");
    }
  }, []);
  useEffect(() => {
    setCheckout(new URLSearchParams(window.location.search).get("checkout"));
    load();
  }, [load]);

  // Returning from Checkout proves nothing: wait for the signed webhook (or reconciliation) to change the plan.
  const waiting = checkout === "returned" && b?.entitlements.plan === "free" && waited < 20;
  useEffect(() => {
    if (!waiting) return;
    const h = setTimeout(() => (setWaited((w) => w + 1), load()), 3000);
    return () => clearTimeout(h);
  }, [waiting, waited, load]);

  async function go(path: string) {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ url: string }>("POST", path, path.endsWith("checkout") ? { plan_id: "creator" } : undefined);
      window.location.assign(r.url);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Billing is unavailable right now.");
      setBusy(false);
    }
  }

  if (error && !b) return <div className="alert bad">{error}</div>;
  if (!b) return <p className="sub">Loading…</p>;
  const e = b.entitlements;
  const paid = e.plan !== "free";
  const active = b.subscriptions.find((s) => ["active", "trialing", "past_due"].includes(s.status));
  return (
    <div className="stack">
      {!b.configured && (
        <div className="alert warn">
          Billing is not set up in this deployment, so every workspace is on the Free plan. An operator enables Stripe test mode with STRIPE_SECRET_KEY,
          STRIPE_WEBHOOK_SECRET and STRIPE_PRICE_CREATOR (see README).
        </div>
      )}
      {checkout === "returned" && !paid && (
        <div className="alert info" role="status">
          {waiting
            ? "Payment submitted. Your plan changes as soon as Stripe confirms it; this page checks every few seconds."
            : "Stripe hasn't confirmed the payment yet. Nothing is lost: the plan updates when the confirmation arrives. Refresh later."}
        </div>
      )}
      {checkout === "returned" && paid && <div className="alert info">Payment confirmed. Your workspace is on the {e.plan} plan.</div>}
      {checkout === "canceled" && <div className="alert info">Checkout canceled. Nothing was charged.</div>}
      {error && <div className="alert bad">{error}</div>}

      <section className="card stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2>Plan</h2>
          {b.configured && <span className="badge">Stripe test mode</span>}
        </div>
        <div className="stat-grid">
          <div className="stat">
            <span className="sub">Current plan</span>
            <strong style={{ textTransform: "capitalize" }}>{e.plan}</strong>
          </div>
          <div className="stat">
            <span className="sub">Longest source per project</span>
            <strong>{e.max_source_minutes} min</strong>
          </div>
          <div className="stat">
            <span className="sub">Analyses at once</span>
            <strong>{e.analyze_concurrency}</strong>
          </div>
        </div>
        {active && (
          <p className="sub" style={{ margin: 0 }}>
            Subscription {active.status}
            {active.current_period_end && `, ${active.cancel_at_period_end ? "ends" : "renews"} ${new Date(active.current_period_end).toLocaleDateString()}`}.
          </p>
        )}
        {!isOwner && <div className="alert info">Only workspace owners can change the plan.</div>}
        {isOwner && b.configured && (
          <div className="row">
            {!active &&
              b.plans
                .filter((p) => p.purchasable)
                .map((p) => (
                  <button key={p.id} className="btn primary" disabled={busy} onClick={() => go("/v1/billing/checkout")}>
                    Upgrade to {p.name}
                  </button>
                ))}
            {b.has_customer && (
              <button className="btn" disabled={busy} onClick={() => go("/v1/billing/portal")}>
                Manage billing in Stripe
              </button>
            )}
          </div>
        )}
      </section>

      <section className="card" style={{ padding: 0, overflowX: "auto" }}>
        <table className="table">
          <thead>
            <tr>
              <th>Plan</th>
              <th>Units each period</th>
              <th>Longest source</th>
              <th>Analyses at once</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Free {e.plan === "free" && <span className="badge ok">current</span>}</td>
              <td className="sub">starter units only</td>
              <td>{b.free.max_source_minutes} min</td>
              <td>{b.free.analyze_concurrency}</td>
            </tr>
            {b.plans.map((p) => (
              <tr key={p.id}>
                <td>
                  {p.name} {e.plan === p.id && <span className="badge ok">current</span>}
                </td>
                <td>{p.period_units}</td>
                <td>{p.max_source_minutes} min</td>
                <td>{p.analyze_concurrency}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <p className="sub">
        Units from a paid period are added when Stripe reports the invoice paid and stay usable until shortly after that period ends. Canceling keeps units you
        already have.
      </p>
    </div>
  );
}
