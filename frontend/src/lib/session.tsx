"use client";

import { createContext, useContext } from "react";
import type { Me } from "./api";

export interface Session {
  me: Me;
  org: Me["workspaces"][number];
  canEdit: boolean;
}

export const SessionCtx = createContext<Session | null>(null);

export function useSession(): Session {
  const s = useContext(SessionCtx);
  if (!s) throw new Error("useSession outside app layout");
  return s;
}

export function stateBadge(state: string): string {
  if (["READY", "SUCCEEDED"].includes(state)) return "badge ok";
  if (["FAILED", "CANCELED", "DELETED"].includes(state)) return "badge bad";
  if (["QUEUED", "CANCEL_REQUESTED", "RETRY_WAIT"].includes(state)) return "badge";
  return "badge run";
}
