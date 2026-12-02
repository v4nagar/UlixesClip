import { describe, expect, it } from "vitest";
import { replayHistory, type RevisionStep } from "../src/index.js";

const edit = (revision: number): RevisionStep => ({ revision, operation_type: "timeline.trim" });
const undo = (revision: number, from: number): RevisionStep => ({ revision, operation_type: "revision.undo", restored_from: from });
const redo = (revision: number, from: number): RevisionStep => ({ revision, operation_type: "revision.redo", restored_from: from });

describe("replayHistory", () => {
  it("initial revision has nothing to undo or redo", () => {
    expect(replayHistory([{ revision: 1, operation_type: "initial" }])).toEqual({ logical: 1, undo: null, redo: null });
  });

  it("undo walks back, redo walks forward, both as new revisions", () => {
    const h = [{ revision: 1, operation_type: "initial" }, edit(2), edit(3)];
    expect(replayHistory(h)).toEqual({ logical: 3, undo: 2, redo: null });
    h.push(undo(4, 2));
    expect(replayHistory(h)).toEqual({ logical: 2, undo: 1, redo: 3 });
    h.push(undo(5, 1));
    expect(replayHistory(h)).toEqual({ logical: 1, undo: null, redo: 2 });
    h.push(redo(6, 2));
    expect(replayHistory(h)).toEqual({ logical: 2, undo: 1, redo: 3 });
    h.push(redo(7, 3));
    expect(replayHistory(h)).toEqual({ logical: 3, undo: 2, redo: null });
  });

  it("a new edit after undo clears redo; undo then returns to the state it replaced", () => {
    const h = [{ revision: 1, operation_type: "initial" }, edit(2), undo(3, 1), edit(4)];
    expect(replayHistory(h)).toEqual({ logical: 4, undo: 1, redo: null });
  });

  it("explicit restore is an ordinary, undoable edit", () => {
    const h = [{ revision: 1, operation_type: "initial" }, edit(2), edit(3), { revision: 4, operation_type: "revision.restore", restored_from: 1 }];
    expect(replayHistory(h)).toEqual({ logical: 4, undo: 3, redo: null });
  });

  it("order of input does not matter and inconsistent logs are rejected", () => {
    expect(replayHistory([edit(2), { revision: 1, operation_type: "initial" }]).undo).toBe(1);
    expect(() => replayHistory([{ revision: 1, operation_type: "initial" }, undo(2, 1)])).toThrow(/undoes nothing/);
    expect(() => replayHistory([{ revision: 1, operation_type: "initial" }, edit(2), undo(3, 2)])).toThrow(/undoes nothing/);
  });
});
