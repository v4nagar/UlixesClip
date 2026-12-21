"use client";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { useSession } from "@/lib/session";
import { uploadFile } from "@/lib/upload";
import { api } from "@/lib/api";
import {
  sourceTime,
  activeAt,
  makeLayer,
  projectLength,
  type MediaLayer,
  clock,
  draftStore,
  duration,
  empty,
  exportSettings,
  profiles,
  pictureScale,
  type Resolution,
  inspect,
  layout,
  transitionLimit,
  type TransitionKind,
  locate,
  looks,
  ratios,
  split,
  total,
  type Draft,
  type Shot,
} from "./sequence";
import { LayerInspector, PreviewLayer, LayerRow, type LayerActions } from "./Layers";
import { toggleKey, editTime } from "./keyframes";
import { Monitor } from "./Monitor";
import { TransitionTrack, TransitionEditor } from "./TransitionTrack";
import { Library } from "./Library";
import { Effects, Layer, Movement, Picture, Sound, TextStyle } from "./Tools";
import { Wave } from "./Wave";
import {
  applyStyle,
  editPoints,
  grabFrame,
  nextPoint,
  pickStyle,
  snapLayer,
  toggleMarker,
  type Style,
} from "./timeline";
import { graphicLayer, newShape, newText, stickers, type Graphic } from "./graphics";
import { AudioTracks } from "./AudioTracks";
import { loadFont, parseCube, stabilize } from "./picture";
import { Finishing, FinishPreview } from "./Finishing";
import { loadGif } from "./gif";
import { Projects, Shortcuts, bindings, type Keys } from "./Projects";
import { QueueProvider, Batch } from "./Queue";
import { readPreferences } from "../../../lib/preferences";
import "./studio.css";

async function openExport(exportId: string): Promise<Draft> {
  const item = await api<{ clip_id: string; revision: number; downloads?: { mp4: { url: string } } }>(
    "GET",
    "/v1/exports/" + exportId,
  );
  if (!item.downloads?.mp4) throw Error("This export is unavailable.");
  const clip = await api<{ title: string }>("GET", "/v1/clips/" + item.clip_id);
  const res = await fetch(item.downloads.mp4.url);
  if (!res.ok) throw Error("Could not load this export. Refresh to retry.");
  const name = clip.title + " v" + item.revision;
  const shot = await inspect(new File([await res.blob()], name + ".mp4", { type: "video/mp4" }));
  const ratio = (Object.keys(ratios) as Draft["ratio"][]).find((key) => {
    const [w, h] = ratios[key];
    return w * shot.sourceHeight! === h * shot.sourceWidth!;
  });
  return { ...empty, name, ratio: ratio ?? empty.ratio, clips: [shot] };
}

export default function Studio() {
  return (
    <Suspense fallback={<p>Opening Studio…</p>}>
      <StudioDraft />
    </Suspense>
  );
}

function StudioDraft() {
  const { org, me, canEdit } = useSession();
  const id = useSearchParams().get("export");
  const source = id && /^[a-f0-9-]{36}$/i.test(id) ? id : "";
  const project = useSearchParams().get("project") ?? "";
  const scope = me.user.id + ":" + org.id;
  const key = scope + (source ? ":export:" + source : /^[a-f0-9-]{36}$/i.test(project) ? ":project:" + project : "");
  return canEdit ? (
    <QueueProvider key={scope}>
      <Editor key={key} scope={scope} storageKey={key} exportId={source} />
    </QueueProvider>
  ) : (
    <p>Ask a workspace editor for editing access.</p>
  );
}

function Editor({ storageKey, exportId, scope }: { scope: string; storageKey: string; exportId: string }) {
  const { org } = useSession();
  const [stabilizing, setStabilizing] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [keys, setKeys] = useState<Keys>(bindings);
  const keysId = "studio:shortcuts:" + scope;
  useEffect(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(keysId) ?? "null");
      if (stored && Object.keys(bindings).every((k) => /^[a-z]$/.test(stored[k]))) setKeys(stored);
    } catch {}
  }, [keysId]);
  const [draft, setDraft] = useState(empty);
  const [tool, setTool] = useState("Trim");
  const [ready, setReady] = useState(false);
  const [save, setSave] = useState("Opening draft…");
  const [error, setError] = useState("");
  const [recording, setRecording] = useState(false);
  const [playing, play] = useState(false);
  const [time, setTime] = useState(0);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [resolution, setResolution] = useState<Resolution>(1080);
  const settings = exportSettings(draft.ratio, resolution);
  const enlarged = draft.clips.some(
    (s) =>
      s.sourceWidth &&
      s.sourceHeight &&
      pictureScale(s, settings.width, settings.height, s.sourceWidth, s.sourceHeight) *
        Math.max(s.zoom, s.motion?.zoom ?? 1) >
        1.001,
  );
  const [zoom, setZoom] = useState(1);
  const [result, setResult] = useState("");
  const abort = useRef<AbortController | null>(null);
  const past = useRef<Draft[]>([]),
    future = useRef<Draft[]>([]);
  const drag = useRef(-1);
  const scroller = useRef<HTMLDivElement>(null);
  const files = useRef<HTMLInputElement>(null),
    music = useRef<HTMLInputElement>(null);
  const layerFiles = useRef<HTMLInputElement>(null);
  const [selected, setSelected] = useState("");
  const [snapping, setSnapping] = useState(true);
  const copied = useRef<Style | null>(null);
  const [hasStyle, setHasStyle] = useState(false);
  const [libraryLayer, setLibraryLayer] = useState(false);
  const { clips, layers = [] } = draft;
  const spans = layout(clips);
  const [cutId, setCutId] = useState("");
  const previewEnd = useRef<number | null>(null);
  const [playbackId, setPlaybackId] = useState(0);
  const transitionProps = {
    spans,
    len: projectLength(draft),
    selected: clips.findIndex((s, j) => s.id === cutId && j < clips.length - 1),
    select(j: number) {
      setCutId(clips[j]?.id ?? "");
      if (j >= 0) {
        setSelected("");
        seek(spans[j].right);
      }
    },
    update(j: number, kind: TransitionKind | null, seconds: number, gesture?: string) {
      const a = clips[j],
        b = clips[j + 1],
        copy = [...clips];
      seconds = Math.min(transitionLimit(a, b), Math.max(1, Math.round(seconds * 30)) / 30);
      copy[j] = { ...a, transition: kind ? { kind, to: b.id, seconds } : undefined };
      change({ ...draft, clips: copy }, layout(copy)[j].right, gesture ? a.id + gesture : "");
    },
    preview(j: number) {
      const s = spans[j];
      setPlaybackId((n) => n + 1);
      previewEnd.current = Math.min(len, s.until + 0.45);
      setTime(Math.max(0, s.until - s.outgoing - 0.45));
      play(true);
    },
  };
  const len = projectLength(draft),
    baseLength = total(clips);
  const { i, local, offset } = locate(clips, time);
  const tail = time >= baseLength && len > baseLength;
  const c = clips[i];
  const li = layers.findIndex((l) => l.id === selected);
  const layer = layers[li];
  const viewTime = Math.min(time, Math.max(0, len - 0.00001));
  const canSplit = layer
    ? !layer.locked && time - layer.at >= 0.1 && layer.at + duration(layer) - time >= 0.1
    : !tail && c && sourceTime(c, local) - c.start >= 0.1 && c.end - sourceTime(c, local) >= 0.1;
  const actions: LayerActions = {
    async track(l) {
      if (!spans[i]) return fail("Add a main video first.");
      play(false);
      setBusy(true);
      try {
        const { trackMotion } = await import("./tracking");
        const next = await trackMotion(l, spans[i], draft.ratio, time);
        if (current.current === draft) actions.update(next, time);
      } catch (e) {
        fail(String(e));
      } finally {
        setBusy(false);
      }
    },
    drag(initial, mode, delta, tolerance) {
      return snapLayer(initial, mode, delta, snapping ? editPoints(draft, initial.id) : [], tolerance);
    },
    preview(start, end) {
      setPlaybackId((n) => n + 1);
      previewEnd.current = Math.min(len, end);
      setTime(start);
      play(true);
    },
    fail,
    select(id, at) {
      setCutId("");
      setSelected(id);
      seek(at ?? time);
    },
    update(next, t, field) {
      if (layers.find((l) => l.id === next.id)?.locked) return;
      setSelected(next.id);
      const pos = t ?? (activeAt(next, time) ? time : next.at);
      change({ ...draft, layers: layers.map((l) => (l.id === next.id ? next : l)) }, pos, field ? next.id + field : "");
    },
    reorder(id, delta, gesture) {
      const copy = [...layers],
        from = copy.findIndex((l) => l.id === id),
        to = Math.max(0, Math.min(layers.length - 1, from + delta));
      if (from < 0 || from === to || layers.slice(Math.min(from, to), Math.max(from, to) + 1).some((l) => l.locked))
        return;
      copy.splice(to, 0, ...copy.splice(from, 1));
      change({ ...draft, layers: copy }, time, gesture ? id + gesture : "");
    },
  };
  function insertLayers(shots: Shot[], base = draft, at = time) {
    const incoming = shots.map((s) => makeLayer(s, at));
    setSelected(incoming[incoming.length - 1].id);
    change({ ...base, layers: [...(base.layers ?? []), ...incoming] }, at, "", base);
  }
  function removeSelected() {
    if (layer?.locked) return;
    if (!layer) {
      if (c && !tail) replace(1);
      return;
    }
    setSelected("");
    change({ ...draft, layers: layers.filter((l) => l.id !== layer.id) });
  }
  function duplicate() {
    if (!layer) {
      if (c && !tail) replace(1, c, { ...c, id: crypto.randomUUID() });
      return;
    }
    const clone = { ...layer, id: crypto.randomUUID(), at: layer.at + duration(layer) };
    setSelected(clone.id);
    change({ ...draft, layers: [...layers, clone] }, clone.at);
  }
  function splitHere() {
    if (layer) {
      if (!canSplit) return;
      const cut = layer.start + (time - layer.at) * layer.speed;
      const right = { ...layer, id: crypto.randomUUID(), start: cut, at: time, enter: undefined };
      const copy = [...layers];
      copy.splice(li, 1, { ...layer, end: cut, exit: undefined }, right);
      setSelected(right.id);
      change({ ...draft, layers: copy });
      return;
    }
    const parts = c && split(c, local);
    if (parts) replace(1, ...parts);
  }
  function jump(dir: 1 | -1) {
    const to = nextPoint(editPoints(draft), time, dir);
    if (to !== undefined) seek(to);
  }
  function mark() {
    change({ ...draft, markers: toggleMarker(draft.markers, time) });
  }
  function copyStyle() {
    if (!c || tail) return;
    copied.current = pickStyle(c);
    setHasStyle(true);
  }
  function pasteStyle(all = false) {
    const style = all && c ? pickStyle(c, ["color"]) : copied.current;
    if (!style) return;
    const copy = clips.map((s, j) => (all || j === i ? applyStyle(s, style) : s));
    change({ ...draft, clips: copy });
  }
  async function freeze() {
    if (!c || tail || c.image) return;
    play(false);
    setBusy(true);
    try {
      const still = await inspect(await grabFrame(c.file, sourceTime(c, local)));
      const style = pickStyle(c, ["color"]);
      const frame: Shot = {
        ...still,
        ...style,
        fit: c.fit,
        x: c.x,
        y: c.y,
        zoom: c.zoom,
        rotation: c.rotation,
        mirror: c.mirror,
        end: 2,
      };
      const parts = split(c, local);
      if (parts) replace(1, parts[0], frame, parts[1]);
      else {
        const copy = [...clips];
        const at = local < duration(c) / 2 ? i : i + 1;
        copy.splice(at, 0, frame);
        change({ ...draft, clips: copy }, layout(copy)[at].left);
      }
    } catch (e) {
      fail(String(e));
    } finally {
      setBusy(false);
    }
  }
  function detachAudio() {
    if (!c || tail || c.image) return;
    const span = spans[i];
    const sound: MediaLayer = {
      ...makeLayer(c, span.at),
      audioOnly: true,
      eq: c.eq,
      noiseGate: c.noiseGate,
      opacity: 0,
      scale: 0.08,
      x: 0.95,
      y: 0.95,
      muted: false,
    };
    const copy = [...clips];
    copy[i] = { ...c, muted: true };
    setSelected(sound.id);
    change({ ...draft, clips: copy, layers: [...layers, sound] });
  }
  async function card(kind: string, at?: number) {
    play(false);
    setBusy(true);
    try {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1000;
      const g = canvas.getContext("2d")!,
        gradient = g.createLinearGradient(0, 0, 900, 1000);
      gradient.addColorStop(0, kind === "Intro" ? "#133647" : "#331838");
      gradient.addColorStop(1, "#090b19");
      g.fillStyle = gradient;
      g.fillRect(0, 0, 1000, 1000);
      g.fillStyle = kind === "Intro" ? "#55ecd1" : "#ff874d";
      g.fillRect(439, 590, 122, 7);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
      if (!blob) throw Error("Could not create card.");
      const shot: Shot = {
        ...(await inspect(new File([blob], kind + ".png", { type: "image/png" }))),
        end: 3,
        fit: "cover",
        position: 0.5,
        size: 8,
        title: kind === "Intro" ? draft.name : "Thanks for watching",
        titleAnim: kind === "Intro" ? "rise" : "fade",
        fade: 0.25,
      };
      const index = at === undefined ? (kind === "Intro" ? 0 : clips.length) : spans.findIndex((s) => s.right > at);
      const copy = [...clips];
      const slot = index < 0 ? clips.length : index;
      copy.splice(slot, 0, shot);
      setSelected("");
      setTool("Text");
      change({ ...draft, clips: copy }, layout(copy)[slot].at + 0.65);
    } catch (err) {
      fail(String(err));
    } finally {
      setBusy(false);
    }
  }
  async function addGraphic(g: Graphic, adjustment?: string, sticker = false) {
    play(false);
    try {
      const l = await graphicLayer(
        g,
        Math.min(time, Math.max(0, len - 0.5)),
        len ? Math.min(4, Math.max(1, len - time)) : 4,
      );
      if (sticker) {
        l.enter = { kind: "pop", seconds: 0.4 };
        l.exit = { kind: "spin", seconds: 0.32 };
      }
      if (adjustment) {
        l.graphic = undefined;
        l.adjustment = adjustment;
        l.at = time;
        l.end = Math.max(0.1, baseLength - time);
      }
      setSelected(l.id);
      change({ ...draft, layers: [...layers, l] }, l.at);
    } catch (e) {
      fail(String(e));
    }
  }
  async function restore(value: Draft) {
    setBusy(true);
    play(false);
    try {
      for (const c of value.clips) if (c.customFont) c.font = await loadFont(c.customFont);
      await Promise.all([...value.clips, ...(value.layers ?? [])].map((c) => loadGif(c.file)));
      setSelected("");
      setCutId("");
      change(value, 0);
    } catch (e) {
      fail(String(e));
    } finally {
      setBusy(false);
    }
  }
  const lastEdit = useRef({ field: "", at: 0 });
  const current = useRef(draft);
  current.current = draft;
  function fail(msg: string) {
    play(false);
    setError(msg);
  }
  useEffect(() => {
    let live = true;
    async function init() {
      const prefs = readPreferences(scope);
      setResolution(prefs.resolution);
      setSnapping(prefs.snapping);
      let initial: Draft = empty;
      try {
        initial = (await draftStore(storageKey)) || (exportId ? empty : { ...empty, ratio: prefs.ratio });
      } catch {
        if (live) setError("Browser storage is unavailable. Export before leaving.");
      }
      if (!live) return;
      const url = new URL(location.href),
        id = url.searchParams.get("clip");
      if (exportId && initial === empty) {
        try {
          initial = await openExport(exportId);
        } catch (e) {
          if (live) setError(String(e));
          return;
        }
      } else if (!exportId && id && /^[a-f0-9-]{36}$/i.test(id)) {
        try {
          const item = await api<{ title: string; preview?: { url: string; stale: boolean } }>(
            "GET",
            "/v1/clips/" + id,
          );
          if (!item.preview || item.preview.stale)
            throw Error("Wait for the current clip preview to finish, then try again.");
          const res = await fetch(item.preview.url);
          if (!res.ok) throw Error("Preview unavailable.");
          const shot = await inspect(new File([await res.blob()], item.title + ".mp4", { type: "video/mp4" }));
          if (!live) return;
          past.current = [initial];
          setTime(total(initial.clips));
          initial = { ...initial, clips: [...initial.clips, shot] };
        } catch (e) {
          if (live) setError(String(e));
        }
        if (live) history.replaceState(null, "", url.pathname);
      }
      if (live) {
        try {
          await Promise.all([...initial.clips, ...(initial.layers ?? [])].map((c) => loadGif(c.file)));
        } catch (err) {
          setError(String(err));
        }
        for (const shot of initial.clips)
          if (shot.customFont) {
            try {
              shot.font = await loadFont(shot.customFont);
            } catch {
              setError("Could not load " + shot.customFont.name);
            }
          }
        if (!live) return;
        setDraft(initial);
        setReady(true);
      }
    }
    init();
    return () => {
      live = false;
      abort.current?.abort();
    };
  }, [storageKey, exportId]);
  useEffect(() => {
    if (!ready) return;
    let active = true;
    setSave("Saving…");
    const persist = () =>
      draftStore(storageKey, draft)
        .then(() => {
          if (active) setSave("Saved in this browser");
        })
        .catch(() => {
          if (active) setSave("Unsaved · check browser storage");
        });
    let pending = true;
    const timer = setTimeout(() => {
      pending = false;
      void persist();
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
      if (pending && current.current === draft) void persist();
    };
  }, [draft, ready, storageKey]);
  useEffect(() => {
    const el = scroller.current;
    if (!el || !playing || !len || zoom === 1) return;
    const x = (time / len) * el.scrollWidth;
    if (x < el.scrollLeft || x > el.scrollLeft + el.clientWidth - 12)
      el.scrollLeft = Math.max(0, x - el.clientWidth / 4);
  }, [time, playing, zoom, len]);
  useEffect(
    () => () => {
      if (result) URL.revokeObjectURL(result);
    },
    [result],
  );
  function seek(t: number) {
    previewEnd.current = null;
    play(false);
    setTime(Math.max(0, Math.min(len, t)));
  }
  function tick(t: number) {
    if (previewEnd.current !== null && t >= previewEnd.current) {
      seek(previewEnd.current);
      return false;
    }
    if (t >= len - 0.00001) {
      play(false);
      setTime(len);
    } else setTime(t);
    return t < len - 0.00001;
  }
  function toggle() {
    previewEnd.current = null;
    if (!len) return;
    if (time >= len - 0.001) setTime(0);
    play(!playing);
  }
  function change(next: Draft, t = time, field = "", previous = draft) {
    previewEnd.current = null;
    play(false);
    setResult("");
    const last = lastEdit.current;
    if (!field || last.field !== field || Date.now() - last.at > 600)
      past.current = [...past.current.slice(-49), previous];
    lastEdit.current = { field, at: Date.now() };
    future.current = [];
    setDraft(next);
    setTime(Math.min(t, projectLength(next)));
  }
  function undo(redo = false) {
    const next = (redo ? future : past).current.pop();
    if (!next) return;
    (redo ? past : future).current.push(draft);
    lastEdit.current.field = "";
    play(false);
    setResult("");
    setDraft(next);
    setTime(Math.min(time, projectLength(next)));
  }
  function update(patch: Partial<Shot>) {
    const copy = [...clips];
    copy[i] = { ...c, ...patch };
    const span = layout(copy)[i];
    change(
      { ...draft, clips: copy },
      Math.max(
        span.left,
        Math.min(
          span.right - 0.00001,
          patch.start !== undefined ? span.left : patch.end !== undefined ? span.right : span.at + local,
        ),
      ),
      c.id + Object.keys(patch)[0],
    );
  }
  function replace(n: number, ...shots: Shot[]) {
    const copy = [...clips];
    copy.splice(i, n, ...shots);
    const updated = layout(copy);
    change({ ...draft, clips: copy }, updated[shots.length > 1 ? i + 1 : i]?.left ?? total(copy));
  }
  function move(from: number, to: number) {
    if (from === to || !clips[from] || !clips[to]) return;
    const copy = [...clips];
    copy.splice(to, 0, ...copy.splice(from, 1));
    change({ ...draft, clips: copy }, layout(copy)[to].left);
  }
  async function add(list: File[], asLayer = false, at = time) {
    if (!list.length) return;
    play(false);
    setBusy(true);
    setError("");
    try {
      const shots = [];
      for (const f of list) shots.push(await inspect(f));
      const base = current.current;
      if (asLayer) {
        insertLayers(shots, base, at);
        return;
      }
      setSelected("");
      change({ ...base, clips: [...base.clips, ...shots] }, total(base.clips), "", base);
    } catch (e) {
      fail(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function download(publish = false) {
    play(false);
    setProgress(0);
    setError("");
    setResult("");
    const controller = new AbortController();
    abort.current = controller;
    try {
      const { render } = await import("./render");
      const blob = await render(draft, resolution, controller.signal, setProgress);
      if (controller.signal.aborted) return;
      if (publish) {
        setUploading(true);
        setProgress(0);
        const file = new File([blob], (draft.name.trim() || "Studio").slice(0, 240) + ".mp4", { type: "video/mp4" });
        const session = await uploadFile(
          file,
          org.id,
          (p) => {
            setProgress(Math.round((100 * p.sentBytes) / p.totalBytes));
          },
          controller.signal,
        );
        if (!controller.signal.aborted) location.assign("/app/publishing?studio=" + session.asset_id);
        return;
      }
      const href = URL.createObjectURL(blob);
      setResult(href);
      const a = document.createElement("a");
      a.href = href;
      a.download = (draft.name || "Studio") + ".mp4";
      a.click();
    } catch (e) {
      if (!controller.signal.aborted) fail("Export failed. " + String(e));
    } finally {
      setUploading(false);
      setProgress(null);
    }
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (
        !ready ||
        busy ||
        progress !== null ||
        (e.target instanceof HTMLElement &&
          e.target.closest("input,select,textarea") &&
          !(
            e.target instanceof HTMLInputElement &&
            e.target.type === "range" &&
            e.key.toLowerCase() === keys.Keyframe
          )) ||
        (e.code === "Space" && e.target instanceof HTMLButtonElement)
      )
        return;
      const cmd = e.ctrlKey || e.metaKey;
      if (cmd && e.key.toLowerCase() === "z") undo(e.shiftKey);
      else if (e.code === "Space") toggle();
      else if (
        layer &&
        !layer.adjustment &&
        !layer.audioOnly &&
        e.key.toLowerCase() === keys.Keyframe &&
        !cmd &&
        !e.repeat
      ) {
        const at = editTime(layer, time);
        actions.update(toggleKey(layer, at), at);
      } else if ((layer || c) && e.key === "Delete") removeSelected();
      else if (canSplit && e.key.toLowerCase() === keys.Split && !cmd) splitHere();
      else if (len && e.key === "ArrowLeft") seek(time - (e.shiftKey ? 1 : 1 / 30));
      else if (len && e.key === "ArrowRight") seek(time + (e.shiftKey ? 1 : 1 / 30));
      else if (len && e.key === "ArrowUp") jump(-1);
      else if (len && e.key === "ArrowDown") jump(1);
      else if (len && e.key === "Home") seek(0);
      else if (len && e.key === "End") seek(len);
      else if (len && e.key.toLowerCase() === keys.Marker && !cmd) mark();
      else if (c && !tail && !layer && e.key.toLowerCase() === keys.Freeze && !cmd) void freeze();
      else if (!cmd && !e.repeat && (layer || c) && e.key.toLowerCase() === keys.Duplicate) duplicate();
      else if (cmd && e.altKey && e.key.toLowerCase() === "c") copyStyle();
      else if (cmd && e.altKey && e.key.toLowerCase() === "v") pasteStyle();
      else return;
      e.preventDefault();
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  if (!ready)
    return error ? (
      <p role="alert">
        {error} <a href="/app/exports">Back to exports</a>
      </p>
    ) : (
      <p>Opening Studio…</p>
    );
  function slider(
    label: string,
    key: "volume" | "x" | "y" | "zoom" | "position" | "size" | "fade",
    min = 0,
    max = 1,
    step = 0.01,
  ) {
    return (
      <label>
        {label} · {key === "fade" ? c[key] + "s" : key === "size" ? c[key] : Math.round(c[key] * 100) + "%"}
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={c[key]}
          onChange={(e) => update({ [key]: +e.target.value })}
        />
      </label>
    );
  }
  return (
    <div
      className="studio"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (!busy && progress === null && e.dataTransfer.files.length) add(Array.from(e.dataTransfer.files));
      }}
    >
      {error && (
        <div role="alert" className="alert bad">
          {error} <button onClick={() => setError("")}>Dismiss</button>
        </div>
      )}
      {progress !== null && (
        <div className="rendering" role="status">
          {stabilizing ? "Stabilizing" : uploading ? "Saving video for YouTube" : "Rendering MP4"} · {progress}%{" "}
          <progress max={100} value={progress} />
          <button onClick={() => abort.current?.abort()}>Cancel</button>
        </div>
      )}
      <fieldset disabled={busy || progress !== null}>
        <div className="tools heading">
          <h1>Studio</h1>
          <div className="name">
            <input
              aria-label="Edit name"
              value={draft.name}
              onChange={(e) => change({ ...draft, name: e.target.value }, time, "name")}
            />
            <small>{busy ? "Processing…" : save}</small>
          </div>
          <button disabled={!past.current.length} onClick={() => undo()}>
            ↶ Undo
          </button>
          <button disabled={!future.current.length} onClick={() => undo(true)}>
            ↷ Redo
          </button>
          <button
            onClick={async () => {
              if (recording) return fail("Stop the voiceover before resetting this project.");
              if (
                !confirm(
                  exportId
                    ? "Reset this draft to the original export? You can undo this change."
                    : "Clear this timeline? A checkpoint will be saved first.",
                )
              )
                return;
              play(false);
              setBusy(true);
              try {
                await draftStore(storageKey, draft, true);
                change(
                  exportId
                    ? await openExport(exportId)
                    : {
                        ...empty,
                        ratio: readPreferences(scope).ratio,
                        name: draft.name,
                        folder: draft.folder,
                        favorite: draft.favorite,
                      },
                  0,
                );
                setCutId("");
                setSelected("");
              } catch (e) {
                fail(String(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            {exportId ? "Reset to original" : "Clear timeline"}
          </button>
          <select
            aria-label="Resolution"
            value={resolution}
            onChange={(e) => {
              setResolution(Number(e.target.value) as Resolution);
              setResult("");
            }}
          >
            <option value="720">720p · HD</option>
            <option value="1080">1080p · High</option>
            <option value="1440">1440p · QHD</option>
            <option value="2160">2160p · 4K</option>
          </select>
          <button className="primary" disabled={!len} onClick={() => download()}>
            Export MP4 ↗
          </button>
          <button
            disabled={!len}
            onClick={() => download(true)}
            title="Render and upload this edit to your workspace for review"
          >
            Prepare for YouTube
          </button>
          {result && (
            <a href={result} download={draft.name + ".mp4"}>
              Download again
            </a>
          )}
        </div>
        <div className="export-info">
          <small>
            {settings.width} × {settings.height} · 30 fps · {profiles[resolution]} Mbps target · 48 kHz stereo
          </small>
          {enlarged && (
            <small>
              Some clips will be enlarged. For sharper results, use originals or finished exports instead of previews.
            </small>
          )}
        </div>
        <div className="desk">
          <section className="panel assets">
            <Projects
              recording={recording}
              d={draft}
              scope={scope}
              id={storageKey}
              fail={fail}
              restore={restore}
              change={(p) => change({ ...draft, ...p }, time, Object.keys(p)[0])}
            />
            <Batch draft={draft} resolution={resolution} disabled={!len} />
            <Shortcuts
              keys={keys}
              update={(k) => {
                setKeys(k);
                try {
                  localStorage.setItem(keysId, JSON.stringify(k));
                } catch {
                  fail("Cannot save shortcut settings in this browser.");
                }
              }}
            />
            <h2>Media</h2>
            <input
              hidden
              ref={files}
              type="file"
              accept="video/*,image/jpeg,image/png,image/webp,image/gif"
              multiple
              onChange={(e) => {
                add(Array.from(e.target.files || []));
                e.target.value = "";
              }}
            />
            <button className="drop" onClick={() => files.current?.click()}>
              ＋ Add clips or images<small>or drop files here</small>
            </button>
            <input
              type="file"
              hidden
              multiple
              aria-label="Layer files"
              ref={layerFiles}
              accept="video/*,image/jpeg,image/png,image/webp,image/gif"
              onChange={(e) => {
                add(Array.from(e.target.files ?? []), true);
                e.target.value = "";
              }}
            />
            <button className="add-layer" onClick={() => layerFiles.current?.click()}>
              ＋ Add video or image layer
            </button>
            <button disabled={time >= baseLength} onClick={() => addGraphic(newShape("rect"), "Cold steel")}>
              ＋ Adjustment layer
            </button>
            <AudioTracks
              recording={setRecording}
              locked={busy || progress !== null}
              time={time}
              pause={() => play(false)}
              fail={fail}
              add={(tracks) => {
                const base = current.current;
                setSelected(tracks[0].id);
                setCutId("");
                change({ ...base, layers: [...(base.layers ?? []), ...tracks] }, tracks[0].at, "", base);
              }}
            />
            <h3>Soundtrack</h3>
            <input
              hidden
              ref={music}
              type="file"
              accept="audio/*"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) change({ ...draft, music: file });
                e.target.value = "";
              }}
            />
            <button onClick={() => music.current?.click()}>{draft.music ? "Replace music" : "＋ Add music"}</button>
            {draft.music && (
              <>
                <small>{draft.music.name}</small>
                <label>
                  Music · {Math.round(draft.level * 100)}%
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step=".01"
                    value={draft.level}
                    onChange={(e) => change({ ...draft, level: +e.target.value }, time, "music")}
                  />
                </label>
                <label>
                  Duck under dialogue · {Math.round((draft.duck ?? 0) * 100)}%
                  <input
                    type="range"
                    min="0"
                    max="0.9"
                    step=".05"
                    value={draft.duck ?? 0}
                    onChange={(e) => change({ ...draft, duck: +e.target.value }, time, "duck")}
                  />
                </label>
                <button onClick={() => change({ ...draft, music: undefined })}>Remove music</button>
              </>
            )}
            <Finishing
              d={draft}
              time={time}
              fail={fail}
              patch={(p) => {
                const base = current.current;
                change({ ...base, ...p }, time, Object.keys(p)[0], base);
              }}
            />
            <h3>Text &amp; graphics</h3>
            <div className="pair">
              {(["Intro", "Outro"] as const).map((kind) => (
                <button
                  key={kind}
                  draggable
                  onDragStart={(e) => e.dataTransfer.setData("application/x-studio-card", kind)}
                  onClick={() => void card(kind)}
                >
                  {kind} card
                </button>
              ))}
            </div>
            <small>Click to place at the beginning or end, or drag onto the timeline drop row.</small>
            <button onClick={() => addGraphic(newText())}>＋ Text layer</button>
            <div className="stickers" role="group" aria-label="Stickers">
              {stickers.map((e) => (
                <button
                  key={e}
                  title={"Add " + e}
                  onClick={() => addGraphic({ ...newText(e), outline: 0, shadow: false }, undefined, true)}
                >
                  {e}
                </button>
              ))}
            </div>
            <div className="stickers shapes" role="group" aria-label="Shapes">
              {(
                [
                  ["rect", "▬"],
                  ["round", "▢"],
                  ["circle", "●"],
                  ["arrow", "➜"],
                  ["bar", "▭"],
                ] as const
              ).map(([shape, icon]) => (
                <button key={shape} title={"Add " + shape} onClick={() => addGraphic(newShape(shape))}>
                  {icon}
                </button>
              ))}
            </div>
            <label className="layer-option">
              <input
                type="checkbox"
                checked={!!draft.progress}
                onChange={(e) =>
                  change({
                    ...draft,
                    progress: e.target.checked ? { color: "#ff4f8b", height: 0.008, top: false } : undefined,
                  })
                }
              />{" "}
              Progress bar
            </label>
            {draft.progress && (
              <div className="pair">
                <input
                  type="color"
                  aria-label="Progress bar color"
                  value={draft.progress.color}
                  onChange={(e) =>
                    change({ ...draft, progress: { ...draft.progress!, color: e.target.value } }, time, "bar")
                  }
                />
                <button
                  aria-pressed={draft.progress.top}
                  onClick={() => change({ ...draft, progress: { ...draft.progress!, top: !draft.progress!.top } })}
                >
                  {draft.progress.top ? "Top" : "Bottom"}
                </button>
              </div>
            )}
            <h3>Workspace</h3>
            <label className="layer-option">
              <input type="checkbox" checked={libraryLayer} onChange={(e) => setLibraryLayer(e.target.checked)} />{" "}
              Import as layer
            </label>
            <Library add={(list) => add(list, libraryLayer)} fail={fail} />
          </section>
          <section className="screen">
            <div className="tools">
              <span>Preview</span>
              <select
                aria-label="Canvas ratio"
                value={draft.ratio}
                onChange={(e) => change({ ...draft, ratio: e.target.value as Draft["ratio"] })}
              >
                {Object.keys(ratios).map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </div>
            <div className="stage" onClick={toggle}>
              {len ? (
                <div
                  className="composite"
                  style={{
                    aspectRatio: ratios[draft.ratio].join("/"),
                    width: "min(100cqw, " + (100 * ratios[draft.ratio][0]) / ratios[draft.ratio][1] + "cqh)",
                  }}
                >
                  <Monitor
                    draft={draft}
                    time={time}
                    playing={playing}
                    tick={tick}
                    fail={fail}
                    playbackId={playbackId}
                  />
                  {layers
                    .filter((l) => !l.adjustment && activeAt(l, viewTime))
                    .map((l) => (
                      <PreviewLayer
                        key={l.id}
                        l={l}
                        time={viewTime}
                        ratio={draft.ratio}
                        selected={selected === l.id}
                        playing={playing}
                        actions={actions}
                        locked={busy || progress !== null}
                      />
                    ))}
                  <FinishPreview draft={draft} time={viewTime} />
                </div>
              ) : (
                <div>
                  <strong>Build your first cut</strong>
                  <p>Add videos, photos or workspace clips.</p>
                  <button onClick={() => files.current?.click()}>Choose media</button>
                </div>
              )}
            </div>
            <div className="transport">
              <button disabled={!len} onClick={() => seek(0)} aria-label="Go to beginning">
                |◀
              </button>
              <button disabled={!len} onClick={toggle}>
                {playing ? "Ⅱ Pause" : "▶ Play"}
              </button>
              <output>
                {clock(time)} / {clock(len)}
              </output>
            </div>
          </section>
          <section className="panel inspector" key={layer?.id ?? "base"}>
            {layer ? (
              <>
                <div className="tools">
                  {(["locked", "hidden", "muted"] as const)
                    .filter((k) => !((k === "hidden" && layer.audioOnly) || (k === "muted" && layer.image)))
                    .map((k) => (
                      <button
                        key={k}
                        aria-pressed={!!layer[k]}
                        disabled={!!layer.locked && k !== "locked"}
                        onClick={() =>
                          change({ ...draft, layers: layers.map((l) => (l === layer ? { ...l, [k]: !l[k] } : l)) })
                        }
                      >
                        {k === "locked"
                          ? layer.locked
                            ? "Unlock"
                            : "Lock"
                          : k === "hidden"
                            ? layer.hidden
                              ? "Show"
                              : "Hide"
                            : layer.muted
                              ? "Unmute"
                              : "Mute"}
                      </button>
                    ))}
                </div>
                {layer.locked ? (
                  <small>This track is locked. Unlock it to edit or remove it.</small>
                ) : (
                  <LayerInspector l={layer} time={time} index={li} count={layers.length} actions={actions} />
                )}
                <button onClick={() => setSelected("")}>Done</button>
              </>
            ) : (
              <>
                <h2>{c ? "Clip " + (i + 1) : "Inspector"}</h2>
                {!c || tail ? (
                  <p>Select a timeline clip to trim it, change its look or add text.</p>
                ) : (
                  <>
                    <small>{c.file.name}</small>
                    <div className="tool-picker" role="group" aria-label="Clip tools">
                      {["Trim", "Picture", "Effects", "Motion", "Text", "Overlay", "Audio"].map((name) => (
                        <button
                          key={name}
                          aria-pressed={tool === name}
                          onClick={(e) => {
                            setTool(name);
                            e.currentTarget.closest(".inspector")?.scrollTo(0, 0);
                          }}
                        >
                          {name}
                        </button>
                      ))}
                    </div>
                    {tool === "Trim" && (
                      <>
                        <div
                          className="trimmer"
                          style={{
                            background:
                              "linear-gradient(to right,var(--border) " +
                              (100 * c.start) / c.length +
                              "%,var(--hot) " +
                              (100 * c.start) / c.length +
                              "% " +
                              (100 * c.end) / c.length +
                              "%,var(--border) " +
                              (100 * c.end) / c.length +
                              "%)",
                          }}
                        >
                          {(["start", "end"] as const).map((k) => (
                            <input
                              type="range"
                              key={k}
                              min="0"
                              max={c.length}
                              step=".01"
                              value={c[k]}
                              aria-label={k === "start" ? "Trim start" : "Trim end"}
                              onChange={(e) =>
                                update({
                                  [k]:
                                    k === "start"
                                      ? Math.min(c.end - 0.1, +e.target.value)
                                      : Math.max(c.start + 0.1, +e.target.value),
                                })
                              }
                            />
                          ))}
                        </div>
                        <div className="pair">
                          {(["start", "end"] as const).map((k) => (
                            <label key={k}>
                              {k === "start" ? "In" : "Out"} (s)
                              <input
                                key={c.id + k + c[k]}
                                type="number"
                                step=".01"
                                min="0"
                                max={c.length}
                                defaultValue={+c[k].toFixed(3)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") e.currentTarget.blur();
                                }}
                                onBlur={(e) => {
                                  const n = e.target.valueAsNumber;
                                  if (n >= 0 && n <= c.length && (k === "start" ? c.end - n : n - c.start) >= 0.1)
                                    update({ [k]: n });
                                  else e.target.value = String(c[k]);
                                }}
                              />
                            </label>
                          ))}
                        </div>
                        <div className="pair">
                          <label>
                            Frame
                            <select value={c.fit} onChange={(e) => update({ fit: e.target.value as Shot["fit"] })}>
                              <option value="contain">Fit</option>
                              <option value="cover">Fill</option>
                            </select>
                          </label>
                          <label>
                            Speed
                            <select value={c.speed} onChange={(e) => update({ speed: +e.target.value })}>
                              {Array.from(new Set([0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, c.speed])).map((n) => (
                                <option key={n} value={n}>
                                  {+n.toFixed(2)}×
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                        <div className="pair">
                          {!c.image && (
                            <>
                              <label>
                                Ramp to
                                <select
                                  value={c.endSpeed ?? ""}
                                  onChange={(e) => update({ endSpeed: +e.target.value || undefined })}
                                >
                                  <option value="">Constant</option>
                                  {Array.from(new Set([0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, c.endSpeed]))
                                    .filter(Boolean)
                                    .map((n) => (
                                      <option key={n} value={n}>
                                        {n?.toFixed(2)}×
                                      </option>
                                    ))}
                                </select>
                              </label>
                              <button aria-pressed={!!c.reverse} onClick={() => update({ reverse: !c.reverse })}>
                                {c.reverse ? "Reverse · silent" : "Reverse"}
                              </button>
                            </>
                          )}
                        </div>
                        <div className="pair">
                          <button disabled={!canSplit} onClick={() => update({ ...split(c, local)![1], id: c.id })}>
                            Trim left
                          </button>
                          <button
                            disabled={!canSplit}
                            onClick={() => update({ ...split(c, local)![0], transition: c.transition })}
                          >
                            Trim right
                          </button>
                        </div>
                        <button
                          onClick={() =>
                            update({
                              start: 0,
                              end: c.image ? 4 : c.length,
                              reverse: false,
                              endSpeed: undefined,
                              speed: 1,
                            })
                          }
                        >
                          Reset trim &amp; speed
                        </button>
                      </>
                    )}
                    {tool === "Picture" && (
                      <>
                        <button
                          aria-pressed={!!c.backdrop}
                          onClick={() => update({ backdrop: !c.backdrop, fit: "contain" })}
                        >
                          Blur background
                        </button>
                        {!c.image && (
                          <button
                            onClick={async () => {
                              if (c.stabilization) {
                                update({ stabilization: undefined });
                                return;
                              }
                              const controller = new AbortController();
                              abort.current = controller;
                              play(false);
                              setStabilizing(true);
                              setProgress(0);
                              try {
                                const stabilization = await stabilize(c, controller.signal, setProgress);
                                if (!controller.signal.aborted) update({ stabilization });
                              } catch (e) {
                                if (!controller.signal.aborted) fail(String(e));
                              } finally {
                                setProgress(null);
                                setStabilizing(false);
                              }
                            }}
                          >
                            {c.stabilization ? "Remove stabilization" : "Stabilize video"}
                          </button>
                        )}
                        <small>Stabilization smooths camera shake and zooms in 12%.</small>
                        <label>
                          Import 3D LUT (.cube)
                          <input
                            type="file"
                            accept=".cube"
                            onChange={async (e) => {
                              const file = e.target.files?.[0];
                              e.target.value = "";
                              if (!file) return;
                              play(false);
                              setBusy(true);
                              try {
                                if (file.size > 24000000) throw Error("LUT file too large.");
                                update({ lut: parseCube(await file.text(), file.name) });
                              } catch (err) {
                                fail(String(err));
                              } finally {
                                setBusy(false);
                              }
                            }}
                          />
                        </label>
                        {c.lut && <button onClick={() => update({ lut: undefined })}>Remove {c.lut.name}</button>}
                      </>
                    )}
                    {tool === "Audio" && <Sound c={c} update={update} detach={detachAudio} />}
                    {tool === "Effects" && <Effects c={c} update={update} />}
                    {tool === "Overlay" && <Layer c={c} update={update} />}
                    {tool === "Text" && (
                      <>
                        <label>
                          Upload title font
                          <input
                            type="file"
                            accept=".ttf,.otf,.woff,.woff2"
                            onChange={async (e) => {
                              const file = e.target.files?.[0];
                              e.target.value = "";
                              if (!file) return;
                              play(false);
                              setBusy(true);
                              try {
                                update({ font: await loadFont(file), customFont: file });
                              } catch {
                                fail("Cannot read this font.");
                              } finally {
                                setBusy(false);
                              }
                            }}
                          />
                        </label>
                        <h3>Animated titles</h3>
                        <div className="pair">
                          {Object.entries({
                            Punch: {
                              titleAnim: "pop",
                              font: "Impact, sans-serif",
                              color: "#ffdb43",
                              size: 10,
                              position: 0.5,
                              outline: 0.1,
                              titleBox: false,
                              shadow: true,
                            },
                            Editorial: {
                              titleAnim: "rise",
                              font: "Georgia, serif",
                              color: "#ffffff",
                              size: 6,
                              position: 0.78,
                              outline: 0,
                              titleBox: true,
                              shadow: false,
                            },
                            Terminal: {
                              titleAnim: "type",
                              font: "monospace",
                              color: "#94ffbb",
                              size: 5,
                              position: 0.7,
                              outline: 0,
                              titleBox: true,
                              shadow: false,
                            },
                            Cinema: {
                              titleAnim: "fade",
                              font: "Georgia, serif",
                              color: "#fff6df",
                              size: 7,
                              position: 0.5,
                              outline: 0,
                              titleBox: false,
                              shadow: true,
                            },
                          } as const).map(([name, style]) => (
                            <button
                              key={name}
                              onClick={() =>
                                update({
                                  ...style,
                                  customFont: undefined,
                                  title: c.title || "Your title",
                                  outlineColor: "#14151c",
                                })
                              }
                            >
                              {name}
                            </button>
                          ))}
                        </div>
                        <h3>Title overlay</h3>
                        <textarea
                          aria-label="Title overlay"
                          placeholder="Type your text…"
                          value={c.title}
                          maxLength={180}
                          rows={2}
                          onChange={(e) => update({ title: e.target.value })}
                        />
                        {c.title && (
                          <>
                            <input
                              type="color"
                              aria-label="Text color"
                              value={c.color}
                              onChange={(e) => update({ color: e.target.value })}
                            />
                            {slider("Text size", "size", 2, 15, 1)}
                            {slider("Height", "position", 0.06, 0.94)}
                            <TextStyle c={c} update={update} />
                          </>
                        )}
                      </>
                    )}
                    {tool === "Picture" && (
                      <>
                        <select aria-label="Filter" value={c.look} onChange={(e) => update({ look: e.target.value })}>
                          {Object.keys(looks).map((s) => (
                            <option key={s}>{s}</option>
                          ))}
                        </select>
                        {slider("Fade to black", "fade", 0, 2, 0.1)}
                        <Picture c={c} update={update} />
                      </>
                    )}
                    {tool === "Motion" && (
                      <>
                        <h3>{c.motion ? "Start frame" : "Framing"}</h3>
                        {slider("Zoom", "zoom", 1, 3)}
                        {slider("Horizontal", "x")}
                        {slider("Vertical", "y")}
                        <Movement c={c} update={update} seek={(t) => seek(offset + t)} />
                      </>
                    )}
                  </>
                )}
              </>
            )}{" "}
          </section>
        </div>
        <section className="sequence-panel">
          <div className="tools">
            <h2>Timeline</h2>
            <button title={keys.Split.toUpperCase()} disabled={!canSplit} onClick={splitHere}>
              ✂ Split
            </button>
            <button title={keys.Duplicate.toUpperCase()} disabled={!layer && (!c || tail)} onClick={duplicate}>
              Duplicate
            </button>
            {layer ? (
              <button onClick={() => setSelected("")}>Deselect layer</button>
            ) : (
              <>
                <button disabled={!i || tail} onClick={() => move(i, i - 1)}>
                  ← Earlier
                </button>
                <button disabled={i >= clips.length - 1 || tail} onClick={() => move(i, i + 1)}>
                  Later →
                </button>
              </>
            )}
            <button disabled={layer ? !!layer.locked : !c || tail} onClick={removeSelected}>
              Delete
            </button>
            <button
              title={keys.Freeze.toUpperCase()}
              disabled={!!layer || !c || tail || c.image}
              onClick={() => void freeze()}
            >
              ❄ Freeze
            </button>
            <button title={keys.Marker.toUpperCase()} disabled={!len} onClick={mark}>
              ⚑ Marker
            </button>
            <button title="Ctrl Alt C" disabled={!!layer || !c || tail} onClick={copyStyle}>
              Copy style
            </button>
            <button title="Ctrl Alt V" disabled={!!layer || !c || tail || !hasStyle} onClick={() => pasteStyle()}>
              Paste style
            </button>
            <button
              title="Give every clip this clip's look and color grade"
              disabled={!!layer || !c || tail || clips.length < 2}
              onClick={() => pasteStyle(true)}
            >
              Look → all
            </button>
            <button aria-pressed={snapping} onClick={() => setSnapping(!snapping)}>
              🧲 Snap
            </button>
            <button className="add-layer" onClick={() => layerFiles.current?.click()}>
              ＋ Layer
            </button>
            <label className="zoom">
              Zoom
              <input type="range" min="1" max="8" step=".25" value={zoom} onChange={(e) => setZoom(+e.target.value)} />
            </label>
          </div>
          <TransitionEditor {...transitionProps} />
          <div className="scroll" ref={scroller}>
            <div className="track" style={{ width: zoom * 100 + "%" }}>
              {len > 0 && (
                <div className="time-ruler" aria-hidden="true">
                  {Array.from({ length: Math.round(4 * zoom) + 1 }, (_, n) => (
                    <span key={n}>{clock((len * n) / Math.round(4 * zoom))}</span>
                  ))}
                </div>
              )}
              <input
                aria-label="Playhead"
                type="range"
                min={0}
                max={len || 1}
                step=".001"
                value={time}
                onChange={(e) => seek(+e.target.value)}
              />
              <div
                className="layer-drop"
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (busy || progress !== null) return;
                  const r = e.currentTarget.getBoundingClientRect();
                  const at = Math.max(0, Math.min(len, (len * (e.clientX - r.left)) / r.width));
                  const kind = e.dataTransfer.getData("application/x-studio-card");
                  if (kind === "Intro" || kind === "Outro") void card(kind, at);
                  else if (e.dataTransfer.files.length) add(Array.from(e.dataTransfer.files), true, at);
                  else if (clips[drag.current]) insertLayers([clips[drag.current]], draft, at);
                  drag.current = -1;
                }}
              >
                Drop a file or main clip here at the desired start time
              </div>
              {len > 0 && !!draft.markers?.length && (
                <div className="markers">
                  {draft.markers
                    .filter((m) => m <= len)
                    .map((m) => (
                      <button
                        key={m}
                        className="marker"
                        style={{ left: (100 * m) / len + "%" }}
                        title={"Marker " + clock(m) + " · double-click to remove"}
                        onClick={() => seek(m)}
                        onDoubleClick={() => change({ ...draft, markers: toggleMarker(draft.markers, m) })}
                      />
                    ))}
                </div>
              )}
              {layers
                .map((l, index) => (
                  <LayerRow
                    key={l.id}
                    time={time}
                    index={index}
                    l={l}
                    len={len}
                    selected={selected === l.id}
                    actions={actions}
                  />
                ))
                .reverse()}
              <TransitionTrack {...transitionProps} />
              <div className="strip" onDragEnd={() => (drag.current = -1)}>
                {!len && <small>Drop clips to start your sequence</small>}
                {clips.map((s, j) => (
                  <button
                    className="block"
                    key={s.id}
                    aria-pressed={!layer && !tail && i === j}
                    draggable
                    onDragStart={(e) => {
                      drag.current = j;
                      e.dataTransfer.setData("text/plain", s.id);
                    }}
                    onDragEnd={() => (drag.current = -1)}
                    onDrop={(e) => {
                      if (drag.current >= 0) {
                        e.preventDefault();
                        move(drag.current, j);
                      }
                    }}
                    onClick={() => {
                      setSelected("");
                      setCutId("");
                      seek(spans[j].left);
                    }}
                    style={{
                      width: (100 * (spans[j].right - spans[j].left)) / len + "%",
                      backgroundImage: "linear-gradient(90deg,#10182766,#101827cc),url(" + s.thumb + ")",
                    }}
                    title={s.file.name}
                  >
                    <span>
                      {j + 1} · {s.file.name}
                    </span>
                    <span>
                      {duration(s).toFixed(2)}s {s.title && " · T"}
                      {s.overlay && " · Image"}
                      {s.motion && " · Motion"}
                      {s.muted && " · Muted"}
                      {s.eq && s.eq !== "flat" && " · EQ"}
                    </span>
                    <Wave c={s} />
                  </button>
                ))}
              </div>
              {draft.music && <div className="song">♫ {draft.music.name}</div>}
              {len > 0 && <div className="needle" style={{ left: (100 * time) / len + "%" }} />}
            </div>
          </div>
          <small>
            Drag layers to move · Drag edges to trim · Drag up or down to stack · Space to play ·{" "}
            {keys.Split.toUpperCase()} to split · ← → step one frame (Shift: 1s) · ↑ ↓ jump between edits ·{" "}
            {keys.Marker.toUpperCase()} marker · {keys.Freeze.toUpperCase()} freeze frame · Ctrl Z to undo
          </small>
        </section>
      </fieldset>
    </div>
  );
}
