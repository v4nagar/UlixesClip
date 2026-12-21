import { readPreferences } from "../../../lib/preferences";
import { useState } from "react";
import { draftStore, empty, listProjects, versionKey, type Draft, type ProjectInfo } from "./sequence";
export const bindings = { Split: "s", Keyframe: "k", Marker: "m", Freeze: "f", Duplicate: "d" };
export type Keys = typeof bindings;
export function Shortcuts({ keys, update }: { keys: Keys; update: (k: Keys) => void }) {
  return (
    <details className="drawer">
      <summary>Keyboard shortcuts</summary>
      {(Object.keys(keys) as (keyof Keys)[]).map((k) => (
        <label key={k}>
          {k}
          <select value={keys[k]} onChange={(e) => update({ ...keys, [k]: e.target.value })}>
            {Array.from("abcdefghijklmnopqrstuvwxyz").map((a) => (
              <option value={a} disabled={keys[k] !== a && Object.values(keys).includes(a)} key={a}>
                {a.toUpperCase()}
              </option>
            ))}
          </select>
        </label>
      ))}
      <button onClick={() => update(bindings)}>Reset shortcuts</button>
    </details>
  );
}
export function Projects({
  scope,
  id,
  d,
  change,
  fail,
  restore,
  recording,
}: {
  scope: string;
  id: string;
  d: Draft;
  change: (p: Partial<Draft>) => void;
  fail: (s: string) => void;
  restore: (d: Draft) => Promise<void>;
  recording: boolean;
}) {
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [folder, setFolder] = useState("*"),
    [stars, setStars] = useState(false);
  const [pending, setPending] = useState(false);
  async function run(job: () => Promise<void>) {
    setPending(true);
    try {
      await job();
    } catch (e) {
      fail(String(e));
    } finally {
      setPending(false);
    }
  }
  async function refresh() {
    setProjects(await listProjects(scope));
  }
  async function open(key?: string, copy = false) {
    await draftStore(id, d);
    const next = key ?? scope + ":project:" + crypto.randomUUID();
    if (!key)
      await draftStore(
        next,
        copy
          ? { ...d, name: d.name + " copy", favorite: false }
          : { ...empty, ratio: readPreferences(scope).ratio, folder: d.folder },
      );
    const url = new URL(location.href);
    url.search = "";
    if (next !== scope) {
      const [type, uuid] = next.slice(scope.length + 1).split(":");
      url.searchParams.set(type, uuid);
    }
    history.pushState(null, "", url);
  }
  const versions = projects.find((p) => p.key === id)?.versions ?? [];
  return (
    <details
      className="drawer"
      onToggle={(e) => {
        if (e.currentTarget.open) void run(refresh);
      }}
    >
      <summary>Projects &amp; history</summary>
      {recording && <small>Finish adding audio to switch projects.</small>}
      <fieldset disabled={pending || recording} className="drawer-body">
        <div className="pair">
          <button onClick={() => run(() => open())}>New project</button>
          <button onClick={() => run(() => open(undefined, true))}>Save copy</button>
        </div>
        <label>
          Current folder
          <input placeholder="Unfiled" value={d.folder ?? ""} onChange={(e) => change({ folder: e.target.value })} />
        </label>
        <button onClick={() => change({ favorite: !d.favorite })}>
          {d.favorite ? "★ Favorited" : "☆ Add favorite"}
        </button>
        <h3>Open a project</h3>
        <select aria-label="Filter folder" value={folder} onChange={(e) => setFolder(e.target.value)}>
          <option value="*">All folders</option>
          {Array.from(new Set(projects.map((p) => p.folder))).map((f) => (
            <option key={f} value={f}>
              {f || "Unfiled"}
            </option>
          ))}
        </select>
        <label className="layer-option">
          <input type="checkbox" checked={stars} onChange={(e) => setStars(e.target.checked)} /> Favorites only
        </label>
        {projects
          .filter((p) => p.key !== id && (!stars || p.favorite) && (folder === "*" || p.folder === folder))
          .map((p) => (
            <button key={p.key} onClick={() => run(() => open(p.key))}>
              {p.favorite ? "★ " : ""}
              {p.name || "Untitled"}
              <small>
                {p.folder || "Unfiled"} · {new Date(p.time).toLocaleDateString()}
              </small>
            </button>
          ))}
        {id !== scope && !projects.some((p) => p.key === scope) && (
          <button onClick={() => run(() => open(scope))}>General draft</button>
        )}
        <h3>Version history</h3>
        <small>Last ten checkpoints in this browser. Autosave creates a checkpoint at most once a minute.</small>
        <button
          onClick={() =>
            run(async () => {
              await draftStore(id, d, true);
              await refresh();
            })
          }
        >
          Save checkpoint
        </button>
        {versions.map((t) => (
          <button
            key={t}
            onClick={() =>
              run(async () => {
                const value = await draftStore(versionKey(id, t));
                if (!value) throw Error("This version has expired.");
                await draftStore(id, d, true);
                await restore(value);
                await refresh();
              })
            }
          >
            Restore · {new Date(t).toLocaleString()}
          </button>
        ))}
      </fieldset>
    </details>
  );
}
