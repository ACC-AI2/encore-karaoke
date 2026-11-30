"use client";
import { useActionState } from "react";
import { login, type LoginState } from "@/lib/admin/actions/auth";

export function LoginForm() {
  const [state, action, pending] = useActionState<LoginState, FormData>(login, { error: null });
  return (
    <form action={action} className="ad-panel">
      <div>
        <h1 className="ad-h1">Encore admin</h1>
        <p className="ad-sub" style={{ margin: "4px 0 0" }}>
          The song library and channels. For the owner only.
        </p>
      </div>
      <label className="ad-label" style={{ display: "grid", gap: 4 }}>
        Username
        <input
          className="ad-input"
          type="text"
          name="username"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          required
          autoFocus
          aria-invalid={state.error ? true : undefined}
          aria-describedby={state.error ? "login-error" : undefined}
        />
      </label>
      <label className="ad-label" style={{ display: "grid", gap: 4 }}>
        Password
        <input
          className="ad-input"
          type="password"
          name="password"
          autoComplete="current-password"
          required
          aria-invalid={state.error ? true : undefined}
          aria-describedby={state.error ? "login-error" : undefined}
        />
      </label>
      {state.error && (
        <p id="login-error" className="ad-error" role="alert" style={{ margin: 0 }}>
          {state.error}
        </p>
      )}
      <button className="ad-btn ad-btn-primary" type="submit" disabled={pending}>
        {pending ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}
