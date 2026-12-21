import { useState } from "react";
import "./calendar.css";

type Post = { id: string; title: string; channel: string; date: string; state: string };
type Scheduled = {
  id: string;
  scheduled_at: string | null;
  published_at: string | null;
  state: string;
  metadata: { title: string };
};
export const localDate = (d: Date) =>
  [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
export function calendarDays(month: string) {
  const start = new Date(month + "-01T12:00");
  start.setDate(1 - ((start.getDay() + 6) % 7));
  return Array.from({ length: 42 }, (_, i) => {
    const day = new Date(start);
    day.setDate(day.getDate() + i);
    return localDate(day);
  });
}
export function Calendar({ tasks, scope }: { tasks: Scheduled[]; scope: string }) {
  const key = "studio:calendar:" + scope;
  const today = localDate(new Date());
  const [date, setDate] = useState(today);
  const [time, setTime] = useState("12:00");
  const [title, setTitle] = useState("");
  const [channel, setChannel] = useState("Instagram");
  const [error, setError] = useState("");
  const [plans, setPlans] = useState<Post[]>(() => {
    try {
      const items = JSON.parse(localStorage.getItem(key) ?? "[]");
      return Array.isArray(items) ? items : [];
    } catch {
      return [];
    }
  });
  function save(next: Post[]) {
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setPlans(next);
      setError("");
      setTitle("");
    } catch {
      setError("Cannot save this plan. Check browser storage.");
    }
  }
  const entries = [...plans];
  for (const t of tasks) {
    const stamp = t.published_at ?? t.scheduled_at;
    if (!stamp || t.state === "CANCELED") continue;
    const d = new Date(stamp);
    entries.push({
      id: t.id,
      channel: "YouTube",
      title: t.metadata.title,
      state: t.state,
      date: localDate(d) + "T" + d.toTimeString().slice(0, 5),
    });
  }
  entries.sort((a, b) => a.date.localeCompare(b.date));
  const month = date.slice(0, 7);
  function step(n: number) {
    const day = new Date(month + "-01T12:00");
    day.setMonth(day.getMonth() + n);
    setDate(localDate(day));
  }
  return (
    <section className="card stack planner">
      <div className="row">
        <h2>Publishing calendar</h2>
        <button className="btn small" onClick={() => step(-1)} aria-label="Previous month">
          ‹
        </button>
        <strong>{new Date(date + "T12:00").toLocaleDateString(undefined, { month: "long", year: "numeric" })}</strong>
        <button className="btn small" onClick={() => step(1)} aria-label="Next month">
          ›
        </button>
        <button className="btn small" onClick={() => setDate(today)}>
          Today
        </button>
      </div>
      <p className="sub">
        Times use this device’s time zone. YouTube shows scheduled and published posts from the latest 50 tasks.
        Personal plans stay in this browser and do not publish automatically.
      </p>
      <div className="planner-layout">
        <div className="month-grid">
          {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day) => (
            <small key={day}>{day}</small>
          ))}
          {calendarDays(month).map((day) => {
            const matches = entries.filter((e) => e.date.startsWith(day));
            return (
              <button
                key={day}
                aria-label={day + " · " + matches.length + " posts"}
                data-muted={!day.startsWith(month)}
                aria-pressed={date === day}
                onClick={() => setDate(day)}
              >
                {Number(day.slice(-2))}
                <span>
                  {[...new Set(matches.map((p) => p.channel))].map((c) => (
                    <i
                      key={c}
                      title={c}
                      style={{ background: c === "YouTube" ? "#ed5247" : c === "Instagram" ? "#c962e5" : "#21b7b8" }}
                    />
                  ))}
                </span>
              </button>
            );
          })}
        </div>
        <div className="stack">
          <strong>{new Date(date + "T12:00").toLocaleDateString(undefined, { dateStyle: "full" })}</strong>
          {entries
            .filter((e) => e.date.startsWith(date))
            .map((e) => (
              <div className="planner-entry" key={e.id}>
                <small>
                  {e.date.slice(11)} · {e.channel} · {e.state}
                </small>
                <div>{e.title}</div>
                {e.state === "Personal plan" && (
                  <button className="btn small" onClick={() => save(plans.filter((p) => p.id !== e.id))}>
                    Remove plan
                  </button>
                )}
              </div>
            ))}
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              if (title.trim())
                save([
                  ...plans,
                  {
                    id: crypto.randomUUID(),
                    channel,
                    title: title.trim(),
                    date: date + "T" + time,
                    state: "Personal plan",
                  },
                ]);
            }}
          >
            <input
              aria-label="Post title"
              required
              placeholder="Plan a post"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
            <div className="row">
              <select aria-label="Platform" value={channel} onChange={(e) => setChannel(e.target.value)}>
                <option>Instagram</option>
                <option>TikTok</option>
                <option>YouTube</option>
              </select>
              <input
                type="time"
                aria-label="Planned time"
                required
                value={time}
                onChange={(e) => setTime(e.target.value)}
              />
            </div>
            <button className="btn" disabled={!title.trim()}>
              Add personal plan
            </button>
          </form>
          {error && <small role="alert">{error}</small>}
        </div>
      </div>
    </section>
  );
}
