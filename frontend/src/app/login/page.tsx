"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { api, ApiError } from "@/lib/api";

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(params.get("expired") ? "Your session expired. Sign in again." : null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === "login") await api("POST", "/v1/auth/login", { email, password });
      else await api("POST", "/v1/auth/signup", { email, password, ...(workspace.trim() ? { workspace_name: workspace.trim() } : {}) });
      const next = params.get("next");
      router.replace(next && next.startsWith("/app/") ? next : "/app/projects");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth">
      <div className="card">
        <div className="brand" style={{ padding: "0 0 12px" }}>
          Ulixes<span>Clip</span>
        </div>
        <div className="tabs" role="tablist">
          <button className="btn" role="tab" aria-selected={mode === "login"} onClick={() => setMode("login")}>
            Sign in
          </button>
          <button className="btn" role="tab" aria-selected={mode === "signup"} onClick={() => setMode("signup")}>
            Create account
          </button>
        </div>
        <form className="stack" onSubmit={submit}>
          <label>
            Email
            <input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label>
            Password
            <input
              type="password"
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              required
              minLength={mode === "signup" ? 10 : undefined}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            {mode === "signup" && <span className="hint">At least 10 characters.</span>}
          </label>
          {mode === "signup" && (
            <label>
              Workspace name <span className="hint">Optional</span>
              <input value={workspace} maxLength={120} onChange={(e) => setWorkspace(e.target.value)} />
            </label>
          )}
          {error && (
            <div className="alert bad" role="alert">
              {error}
            </div>
          )}
          <button className="btn primary" disabled={busy} type="submit">
            {busy ? "Please wait…" : mode === "login" ? "Sign in" : "Create account"}
          </button>
        </form>
      </div>
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
