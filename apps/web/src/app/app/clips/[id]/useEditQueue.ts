"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";

export interface PendingOp {
  /** Stable across retries so a request that reached the server but lost its response is replayed, not applied twice. */
  operation_id: string;
  /** Fixed once first sent (same reason); rebased only when the user explicitly reapplies after a conflict. */
  base_revision: number | null;
  type: string;
  payload: Record<string, unknown>;
  label: string;
}

export type SaveState =
  | { kind: "saved" }
  | { kind: "saving" }
  | { kind: "offline" }
  | { kind: "failed"; message: string; label: string }
  | { kind: "conflict"; current_revision: number; by: string | null };

const newOpId = () => `op-${crypto.randomUUID()}`;

/**
 * Sends typed edits one at a time with compare-and-swap on the acknowledged revision.
 * - network failure: keeps the queue ("offline"), retries when the browser is back online and every 5 s;
 * - 409 conflict: keeps the user's edits and stops; the user chooses reload (discard) or reapply on the latest;
 * - 4xx validation: drops that edit and everything queued after it (they were made on top of it) and reports why.
 */
export function useEditQueue<C extends { current_revision: number }>(clipId: string, onApplied: (clip: C) => void) {
  const [queue, setQueue] = useState<PendingOp[]>([]);
  const [state, setState] = useState<SaveState>({ kind: "saved" });
  const ack = useRef<number | null>(null);
  const busy = useRef(false);
  const q = useRef<PendingOp[]>([]);
  const stopped = useRef(false); // conflict: wait for the user
  const applied = useRef(onApplied);
  applied.current = onApplied;

  const sync = () => setQueue([...q.current]);

  const pump = useCallback(async () => {
    if (busy.current || stopped.current || ack.current === null) return;
    const op = q.current[0];
    if (!op) {
      setState((s) => (s.kind === "failed" ? s : { kind: "saved" }));
      return;
    }
    busy.current = true;
    setState({ kind: "saving" });
    if (op.base_revision === null) op.base_revision = ack.current;
    try {
      const clip = await api<C & { current_revision: number }>("POST", `/v1/clips/${clipId}/operations`, {
        operation_id: op.operation_id,
        base_revision: op.base_revision,
        type: op.type,
        payload: op.payload,
      });
      q.current.shift();
      ack.current = clip.current_revision;
      applied.current(clip);
      sync();
      busy.current = false;
      void pump();
    } catch (e) {
      busy.current = false;
      if (e instanceof ApiError && e.status === 0) {
        setState({ kind: "offline" });
      } else if (e instanceof ApiError && e.code === "revision.conflict") {
        stopped.current = true;
        setState({ kind: "conflict", current_revision: Number(e.details.current_revision), by: (e.details.current_created_by as string) ?? null });
      } else {
        const message = e instanceof ApiError ? e.message : "The edit could not be saved.";
        q.current = [];
        sync();
        setState({ kind: "failed", message, label: op.label });
      }
    }
  }, [clipId]);

  useEffect(() => {
    const retry = () => void pump();
    window.addEventListener("online", retry);
    const t = setInterval(() => {
      if (q.current.length && !busy.current && !stopped.current) void pump();
    }, 5000);
    return () => {
      window.removeEventListener("online", retry);
      clearInterval(t);
    };
  }, [pump]);

  // Warn before leaving with unsaved edits.
  useEffect(() => {
    if (!queue.length) return;
    const h = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [queue.length]);

  return {
    queue,
    state,
    /** Revision the server has confirmed; set from every fresh load. */
    setAcknowledged(rev: number) {
      ack.current = rev;
    },
    push(type: string, payload: Record<string, unknown>, label: string) {
      q.current.push({ operation_id: newOpId(), base_revision: null, type, payload, label });
      sync();
      if (state.kind === "failed") setState({ kind: "saving" });
      void pump();
    },
    /** After a conflict: send the same edits again, based on the latest revision (they are re-validated by the server). */
    reapply(latest: number) {
      ack.current = latest;
      q.current = q.current.map((o) => ({ ...o, operation_id: newOpId(), base_revision: null }));
      stopped.current = false;
      sync();
      void pump();
    },
    /** After a conflict: drop local edits and take the latest revision. */
    discard(latest: number) {
      ack.current = latest;
      q.current = [];
      stopped.current = false;
      sync();
      setState({ kind: "saved" });
    },
    dismissError() {
      setState({ kind: "saved" });
    },
    busy: () => busy.current || q.current.length > 0,
  };
}
