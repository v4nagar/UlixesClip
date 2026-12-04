"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";

interface Endpoint { id: string; url: string; events: string[]; disabled_at: string | null }
interface Delivery { id: string; event_type: string; state: string; attempts: number; status_code: number | null; error_code: string | null; created_at: string }
interface Listing { configured: boolean; supported_events: string[]; items: Endpoint[] }

export default function WebhooksTab({ isAdmin }: { isAdmin: boolean }) {
  const [data, setData] = useState<Listing | null>(null);
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<string[]>(["project.ready", "export.ready"]);
  const [secret, setSecret] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => setData(await api<Listing>("GET", "/v1/webhooks")), []);
  const history = useCallback(async (id: string) => {
    setDeliveries((await api<{ items: Delivery[] }>("GET", `/v1/webhooks/${id}/deliveries`)).items);
    setSelected(id);
  }, []);
  async function act(fn: () => Promise<void>) {
    setBusy(true); setError(null);
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : "Request failed."); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    if (isAdmin) load().catch((e: Error) => setError(e.message));
  }, [isAdmin, load]);
  if (!isAdmin) return <p className="sub">Only workspace owners and admins can manage webhooks.</p>;
  return <div className="stack">
    <div><h2>Webhooks</h2><p className="sub">Notify your service when a project or export finishes. Deliveries may arrive more than once; receivers must verify signatures and deduplicate events.</p></div>
    {error && <div className="alert bad" role="alert">{error}</div>}
    {!data && <button className="btn" disabled={busy} onClick={() => act(load)}>Load webhooks</button>}
    {data && !data.configured && <div className="alert info">Webhooks are unavailable until your operator configures the encryption key on the API and integrations worker.</div>}
    {secret && <div className="card stack"><strong>Save this signing secret now. It is shown only once.</strong><code style={{ overflowWrap: "anywhere" }}>{secret}</code><button className="btn" onClick={() => setSecret(null)}>I have saved the secret</button></div>}
    {data?.configured && <form className="card stack" onSubmit={(e) => { e.preventDefault(); void act(async () => {
      const created = await api<Endpoint & { secret: string }>("POST", "/v1/webhooks", { url, events });
      setSecret(created.secret); setUrl(""); await load();
    }); }}>
      <label>Receiver URL<input type="url" required maxLength={2048} placeholder="https://example.com/webhooks/ulixes" value={url} onChange={(e) => setUrl(e.target.value)} /></label>
      <p className="sub">Public HTTPS on port 443, with an IPv4 address. No query parameters or redirects.</p>
      <fieldset><legend>Events</legend>{data.supported_events.map((event) => <label key={event} style={{ display: "flex", gap: 8 }}><input type="checkbox" style={{ width: "auto" }} checked={events.includes(event)} onChange={(e) => setEvents((old) => e.target.checked ? [...old, event] : old.filter((v) => v !== event))} />{event}</label>)}</fieldset>
      <button className="btn primary" disabled={busy || !events.length || !!secret}>Create endpoint</button>
    </form>}
    {data?.items.length === 0 && <p className="sub">No endpoints yet.</p>}
    {data?.items.map((endpoint) => <div className="card stack" key={endpoint.id}>
      <strong style={{ overflowWrap: "anywhere" }}>{endpoint.url}</strong>
      <p className="sub">{endpoint.events.join(", ")} · {endpoint.disabled_at ? "Disabled" : "Active"}</p>
      <div className="row"><button className="btn" disabled={busy} onClick={() => act(() => history(endpoint.id))}>Delivery history</button>
      {!endpoint.disabled_at && <button className="btn" disabled={busy} onClick={() => {
        if (window.confirm("Disable this endpoint and cancel pending deliveries? A request already in flight may still arrive.")) void act(async () => {
          await api("POST", `/v1/webhooks/${endpoint.id}/disable`); await load(); if (selected === endpoint.id) await history(endpoint.id);
        });
      }}>Disable</button>}</div>
      {selected === endpoint.id && <div className="stack">
        <p className="sub">Latest 100 deliveries. Refresh to see updated results.</p>
        {!deliveries.length && <p>No deliveries yet.</p>}
        {deliveries.map((d) => <div key={d.id} className="card">
          <strong>{d.event_type} · {d.state}</strong>
          <p className="sub">{new Date(d.created_at).toLocaleString()} · Attempts: {d.attempts}{d.status_code ? ` · HTTP ${d.status_code}` : ""}{d.error_code ? ` · ${d.error_code}` : ""}</p>
          {d.state === "FAILED" && !endpoint.disabled_at && <button className="btn" disabled={busy} onClick={() => act(async () => { await api("POST", `/v1/webhook-deliveries/${d.id}/retry`); await history(endpoint.id); })}>Retry delivery</button>}
        </div>)}
      </div>}
    </div>)}
  </div>;
}
