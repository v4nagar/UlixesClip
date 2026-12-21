import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ratios, type Draft, type Resolution } from "./sequence";
type Job = { id: string; draft: Draft; resolution: Resolution; percent: number; url?: string; error?: string };
const Context = createContext<(items: Draft[], resolution: Resolution) => void>(() => {});
export function QueueProvider({ children }: { children: ReactNode }) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const urls = useRef(new Set<string>());
  const hasWork = jobs.some((job) => !job.error);
  useEffect(() => {
    if (!hasWork) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasWork]);
  const next = jobs.find((j) => !j.error && !j.url);
  useEffect(
    () => () => {
      for (const url of urls.current) URL.revokeObjectURL(url);
      urls.current.clear();
    },
    [],
  );
  useEffect(() => {
    if (!next) return;
    const controller = new AbortController();
    const update = (patch: Partial<Job>) =>
      setJobs((list) => list.map((j) => (j.id === next.id ? { ...j, ...patch } : j)));
    void (async () => {
      try {
        const { render } = await import("./render");
        controller.signal.throwIfAborted();
        const file = await render(next.draft, next.resolution, controller.signal, (percent) => {
          if (!controller.signal.aborted) update({ percent });
        });
        if (controller.signal.aborted) return;
        const url = URL.createObjectURL(file);
        urls.current.add(url);
        update({ url, percent: 100 });
      } catch (e) {
        if (!controller.signal.aborted) update({ error: String(e) });
      }
    })();
    return () => controller.abort();
  }, [next?.id]);
  return (
    <Context.Provider
      value={(drafts, resolution) =>
        setJobs((list) => [
          ...list,
          ...drafts.map((draft) => ({ draft, resolution, percent: 0, id: crypto.randomUUID() })),
        ])
      }
    >
      {jobs.length > 0 && (
        <section className="studio render-queue">
          <strong>Render queue</strong> · Keep Studio open until you download the files.
          {jobs.map((j) => (
            <div className="tools" key={j.id}>
              <span>
                {j.draft.name} · {j.draft.ratio} · {j.resolution}p
              </span>
              {j.url ? (
                <a download={j.draft.name + "-" + j.draft.ratio.replace(":", "x") + ".mp4"} href={j.url}>
                  Download MP4
                </a>
              ) : j.error ? (
                <small>{j.error}</small>
              ) : j.id === next?.id ? (
                <>
                  <progress max="100" value={j.percent} />
                  {j.percent}%
                </>
              ) : (
                "Waiting"
              )}
              <button
                onClick={() => {
                  if (j.url) {
                    URL.revokeObjectURL(j.url);
                    urls.current.delete(j.url);
                  }
                  setJobs((list) => list.filter((v) => v !== j));
                }}
              >
                {j.error || j.url ? "Dismiss" : "Cancel"}
              </button>
            </div>
          ))}
        </section>
      )}
      {children}
    </Context.Provider>
  );
}
export function Batch({ draft, resolution, disabled }: { draft: Draft; resolution: Resolution; disabled: boolean }) {
  const enqueue = useContext(Context);
  const [selected, setSelected] = useState<Draft["ratio"][]>([draft.ratio]);
  return (
    <details className="drawer">
      <summary>Batch export</summary>
      <small>Queue a snapshot at {resolution}p. You can continue editing while it renders.</small>
      {(Object.keys(ratios) as Draft["ratio"][]).map((r) => (
        <label key={r} className="layer-option">
          <input
            type="checkbox"
            checked={selected.includes(r)}
            onChange={(e) => setSelected(e.target.checked ? [...selected, r] : selected.filter((v) => v !== r))}
          />
          {r}
        </label>
      ))}
      <button
        disabled={disabled || !selected.length}
        onClick={() =>
          enqueue(
            selected.map((ratio) => ({ ...draft, ratio })),
            resolution,
          )
        }
      >
        Queue {selected.length} MP4{selected.length === 1 ? "" : "s"}
      </button>
    </details>
  );
}
