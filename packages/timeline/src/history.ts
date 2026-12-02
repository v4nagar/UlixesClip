import { TimelineError } from "./mapping.js";

/** The parts of a stored revision that undo/redo depend on. */
export interface RevisionStep {
  revision: number;
  /** "initial" | any edit type | "revision.restore" | "revision.undo" | "revision.redo" */
  operation_type: string | null;
  /** For undo/redo/restore: the revision whose composition was copied. */
  restored_from?: number | null;
}

export interface HistoryState {
  /** Revision whose content the current revision equals (the current revision itself unless it came from undo/redo). */
  logical: number;
  /** Revision an undo would restore, or null. */
  undo: number | null;
  /** Revision a redo would restore, or null. */
  redo: number | null;
}

/**
 * Replays the revision log into classic undo/redo stacks. Deterministic: the server derives undo/redo
 * targets from immutable history, so every client sees the same answer and an undo is just another
 * revision (history is never rewritten and old export snapshots stay valid).
 *
 * - an edit or explicit restore pushes the previous state on the undo stack and clears redo;
 * - undo moves the current state to the redo stack and returns to the top of the undo stack;
 * - redo does the reverse.
 */
export function replayHistory(steps: readonly RevisionStep[]): HistoryState {
  const sorted = [...steps].sort((a, b) => a.revision - b.revision);
  if (sorted.length === 0) throw new TimelineError("history.empty", "a clip has at least one revision");
  let logical = sorted[0]!.revision;
  const undo: number[] = [];
  let redo: number[] = [];
  for (const s of sorted.slice(1)) {
    if (s.operation_type === "revision.undo") {
      const target = undo.pop();
      if (target === undefined || target !== s.restored_from) throw new TimelineError("history.inconsistent", `revision ${s.revision} undoes nothing`);
      redo.push(logical);
      logical = target;
    } else if (s.operation_type === "revision.redo") {
      const target = redo.pop();
      if (target === undefined || target !== s.restored_from) throw new TimelineError("history.inconsistent", `revision ${s.revision} redoes nothing`);
      undo.push(logical);
      logical = target;
    } else {
      undo.push(logical);
      redo = [];
      logical = s.revision;
    }
  }
  return { logical, undo: undo.at(-1) ?? null, redo: redo.at(-1) ?? null };
}
