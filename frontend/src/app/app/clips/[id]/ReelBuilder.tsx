"use client";

import { useEffect, useRef, useState } from "react";

interface Moment { id: string; source_start_us: number; source_end_us: number }
interface Word { id: string; source_start_us: number; source_end_us: number; text_original: string; text_corrected: string | null }
const seconds = (us: number) => (us / 1e6).toFixed(2);
const time = (us: number) => `${Math.floor(us / 60e6)}:${((us / 1e6) % 60).toFixed(2).padStart(5, "0")}`;

export default function ReelBuilder({ spans, words, durationUs, sourceUrl, revision, disabled, push, close }: {
  spans: Moment[]; words: Word[]; durationUs: number; sourceUrl: string | null; revision: number;
  disabled: boolean; push: (type: string, payload: Record<string, unknown>, label: string) => void; close: () => void;
}) {
  const [moments, setMoments] = useState<Moment[]>(() => spans.map((s) => ({ ...s })));
  const [start, setStart] = useState("0.00");
  const [end, setEnd] = useState(seconds(Math.min(durationUs, 10e6)));
  const [playing, setPlaying] = useState<Moment | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const initial = useRef({ revision, spans: JSON.stringify(spans) }).current;
  const dirty = JSON.stringify(moments) !== initial.spans;
  const stale = initial.revision !== revision;
  const a = Math.round(Number(start) * 1e6), b = Math.round(Number(end) * 1e6);
  const valid = start.trim() !== "" && end.trim() !== "" && Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= 0 && b > a && b <= durationUs;
  const total = moments.reduce((sum, m) => sum + m.source_end_us - m.source_start_us, 0);
  const outOfOrder = moments.some((m, i) => i > 0 && m.source_start_us < moments[i - 1]!.source_end_us);
  const locked = disabled || stale;
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const move = (i: number, delta: number) => setMoments((old) => {
    const next = [...old]; [next[i], next[i + delta]] = [next[i + delta]!, next[i]!]; return next;
  });
  const preview = (m: Moment) => {
    if (!video.current) return;
    setPlaying(m); video.current.currentTime = m.source_start_us / 1e6;
    void video.current.play().catch(() => setPlaying(null));
  };
  const excerpt = (m: Moment, pad = 0) => words.filter((w) => w.source_end_us > m.source_start_us - pad && w.source_start_us < m.source_end_us + pad)
    .map((w) => w.text_corrected ?? w.text_original).join(" ");
  return <section className="card stack">
    <h2>Highlight reel</h2>
    <p className="sub">Build this clip from selected moments in the same source. Review surrounding speech before adding a moment, then arrange the playback order. Saving replaces this clip’s timeline in one undoable edit.</p>
    {sourceUrl && <video ref={video} src={sourceUrl} controls playsInline preload="metadata" aria-label="Source video for choosing highlights" style={{ width: "100%", maxHeight: 340 }} onTimeUpdate={() => {
      if (playing && video.current && video.current.currentTime >= playing.source_end_us / 1e6) { video.current.pause(); setPlaying(null); }
    }} />}
    <form className="stack" onSubmit={(e) => {
      e.preventDefault(); if (!valid || locked || moments.length >= 500) return;
      setMoments((old) => [...old, { id: `reel-${crypto.randomUUID()}`, source_start_us: a, source_end_us: b }]);
    }}>
      <div className="row" style={{ flexWrap: "wrap", gap: 12, alignItems: "end" }}>
        <label>Start (source seconds)<input type="number" min={0} max={durationUs / 1e6} step="0.01" value={start} disabled={locked} onChange={(e) => setStart(e.target.value)} /></label>
        <label>End (source seconds)<input type="number" min={0} max={durationUs / 1e6} step="0.01" value={end} disabled={locked} onChange={(e) => setEnd(e.target.value)} /></label>
      </div>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <button type="button" className="btn small" disabled={locked || !sourceUrl} onClick={() => setStart((video.current?.currentTime ?? 0).toFixed(2))}>Mark start here</button>
        <button type="button" className="btn small" disabled={locked || !sourceUrl} onClick={() => setEnd((video.current?.currentTime ?? 0).toFixed(2))}>Mark end here</button>
        <button type="button" className="btn small" disabled={!valid || !sourceUrl} onClick={() => preview({ id: "draft", source_start_us: Math.max(0, a - 2e6), source_end_us: Math.min(durationUs, b + 2e6) })}>Play with 2s context</button>
        <button className="btn" disabled={locked || !valid || moments.length >= 500}>Add moment</button>
      </div>
      {valid && <p className="sub">Surrounding transcript: {excerpt({ id: "draft", source_start_us: a, source_end_us: b }, 2e6) || "No transcript covers this range. Review the source audio; captions may be absent."}</p>}
    </form>
    <div className="row" style={{ flexWrap: "wrap" }}><strong>{moments.length} moments · {seconds(total)}s total</strong>
      <button className="btn small" disabled={locked || moments.length < 2} onClick={() => setMoments((old) => [...old].sort((x, y) => x.source_start_us - y.source_start_us))}>Sort by source time</button>
      <button className="btn small" disabled={locked || !moments.length} onClick={() => setMoments([])}>Clear draft</button>
    </div>
    {outOfOrder && <div className="alert info">Some moments overlap or play out of source order. Review the final sequence to ensure it preserves the speaker’s meaning.</div>}
    <ol className="stack" style={{ paddingLeft: 24 }}>
      {moments.map((m, i) => <li key={m.id} className="card stack" style={{ gap: 6 }}>
        <strong>Moment {i + 1} · source {time(m.source_start_us)}–{time(m.source_end_us)}</strong>
        <p className="sub">{excerpt(m) || "No transcript for this moment."}</p>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <button className="btn small" disabled={!sourceUrl} onClick={() => preview(m)}>Play moment</button>
          <button className="btn small" disabled={locked || i === 0} onClick={() => move(i, -1)}>Earlier</button>
          <button className="btn small" disabled={locked || i === moments.length - 1} onClick={() => move(i, 1)}>Later</button>
          <button className="btn small" disabled={locked} onClick={() => setMoments((old) => old.filter((s) => s.id !== m.id))}>Remove moment</button>
        </div>
      </li>)}
    </ol>
    {dirty && <p className="sub" role="status">This draft is not saved. New moments use fit framing unless a split-screen layout is active.</p>}
    {stale && <div className="alert info">The clip changed while this draft was open. Close and reopen the reel builder to use the latest timeline.</div>}
    <div className="row">
      <button className="btn primary" disabled={locked || !dirty || !moments.length} onClick={() => { push("timeline.set_spans", { spans: moments }, `Highlight reel: ${moments.length} moments`); close(); }}>Save reel to this clip</button>
      <button className="btn" onClick={() => { if (!dirty || window.confirm("Discard this unsaved reel draft?")) close(); }}>Close builder</button>
    </div>
  </section>;
}
