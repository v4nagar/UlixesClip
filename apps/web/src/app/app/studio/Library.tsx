import { useEffect, useState } from "react";
import { api } from "@/lib/api";
type Item = {
  id: string;
  title: string;
  preview?: { url: string; stale: boolean };
  downloads?: { mp4: { url: string } };
  clip_title?: string;
  revision?: number;
};
type Page = { items: Item[]; next_cursor?: string };
export function Library({ add, fail }: { add: (files: File[]) => Promise<void>; fail: (s: string) => void }) {
  const [projects, setProjects] = useState<Item[]>([]);
  const [source, setSource] = useState("");
  const [items, setItems] = useState<Item[]>([]);
  const [busy, setBusy] = useState(false);
  const [cursor, setCursor] = useState("");
  const [more, setMore] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    async function load() {
      let after = "",
        list: Item[] = [];
      do {
        const res: Page = await api(
          "GET",
          "/v1/projects?limit=25" + (after ? "&cursor=" + encodeURIComponent(after) : ""),
        );
        list = list.concat(res.items);
        after = res.next_cursor || "";
      } while (after && alive);
      if (alive) setProjects(list);
    }
    load().catch(() => {
      if (alive) setError("Could not load projects.");
    });
    return () => {
      alive = false;
    };
  }, []);
  useEffect(() => {
    let alive = true;
    setBusy(true);
    setError("");
    api<Page>(
      "GET",
      source
        ? "/v1/projects/" + source + "/clips"
        : "/v1/exports?limit=25" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""),
    )
      .then((r) => {
        if (!alive) return;
        setItems((prev) => [
          ...(cursor ? prev : []),
          ...r.items.filter((it) => it.downloads?.mp4 || (it.preview && !it.preview.stale)),
        ]);
        setMore(r.next_cursor || "");
      })
      .catch(() => {
        if (alive) setError("Could not load clips.");
      })
      .finally(() => {
        if (alive) setBusy(false);
      });
    return () => {
      alive = false;
    };
  }, [source, cursor]);
  async function download(item: Item) {
    setBusy(true);
    try {
      const res = await fetch(item.downloads?.mp4.url || item.preview!.url);
      if (!res.ok) throw Error();
      await add([new File([await res.blob()], (item.clip_title || item.title) + ".mp4", { type: "video/mp4" })]);
    } catch {
      fail("Could not import this clip. Refresh its link and retry.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <select
        aria-label="Workspace media"
        value={source}
        onChange={(e) => {
          setCursor("");
          setMore("");
          setItems([]);
          setSource(e.target.value);
        }}
      >
        <option value="">Finished exports</option>
        {projects.map((p) => (
          <option value={p.id} key={p.id}>
            {p.title}
          </option>
        ))}
      </select>
      <small>
        {source ? "Rendered previews · use exports for full quality" : "Full quality · select a project for previews"}
      </small>
      {error && <p>{error}</p>}
      {!busy && !items.length && <small>No ready clips here yet.</small>}
      {items.map((it) => (
        <button className="asset" key={it.id} disabled={busy} onClick={() => download(it)}>
          <span>
            {it.clip_title || it.title}
            {it.revision ? " · v" + it.revision : ""}
          </span>
          <b>＋</b>
        </button>
      ))}
      {busy && <small>Loading…</small>}
      {more && !busy && <button onClick={() => setCursor(more)}>Load more</button>}
    </>
  );
}
