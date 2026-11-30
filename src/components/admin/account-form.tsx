"use client";
import { useActionState, useId } from "react";
import {
  changeAdminCredentials,
  type AccountField,
  type AccountState,
} from "@/lib/admin/actions/account";

const MIN = 8; // MIN_NEW_PASSWORD_LENGTH in src/lib/admin/credentials.ts (server-only)

function Field({
  formId,
  name,
  label,
  type,
  autoComplete,
  hint,
  error,
  defaultValue,
}: {
  formId: string;
  name: AccountField;
  label: string;
  type: "text" | "password";
  autoComplete: string;
  hint?: string;
  error?: string;
  defaultValue?: string;
}) {
  const inputId = `${formId}-${name}`;
  const hintId = hint ? `${inputId}-hint` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  return (
    <div className="ad-account-field">
      <label className="ad-account-label" htmlFor={inputId}>
        {label}
      </label>
      <input
        id={inputId}
        className="ad-input"
        type={type}
        name={name}
        autoComplete={autoComplete}
        defaultValue={defaultValue}
        required
        spellCheck={false}
        autoCapitalize="none"
        aria-invalid={error ? true : undefined}
        aria-describedby={[errorId, hintId].filter(Boolean).join(" ") || undefined}
      />
      {hint && (
        <p id={hintId} className="ad-account-hint">
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId} className="ad-account-fielderror">
          {error}
        </p>
      )}
    </div>
  );
}

export function AccountForm({
  username,
  isDefault,
  changedAt,
  file,
}: {
  username: string;
  isDefault: boolean;
  changedAt: string | null;
  file: string;
}) {
  const [state, action, pending] = useActionState<AccountState, FormData>(changeAdminCredentials, {
    ok: null,
  });
  const id = useId();
  const fields = state.ok === false ? (state.fields ?? {}) : {};
  const shownUsername = state.ok === null ? username : (state.username ?? username);
  return (
    <section className="ad-account" aria-labelledby={`${id}-h`}>
      <h1 id={`${id}-h`} className="ad-h1">
        Account
      </h1>
      <p className="ad-note">
        {isDefault
          ? "You are signed in with the default username and password (admin / admin). Choose your own below."
          : `Username: ${username}.${changedAt ? ` Password last changed ${new Date(changedAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}.` : ""}`}
      </p>

      {/* key: a fresh form after a successful save, so the password boxes are empty. */}
      <form
        key={state.ok === true ? state.message + state.username : "form"}
        action={action}
        className="ad-panel ad-account-form"
        noValidate
      >
        <Field
          formId={id}
          error={fields.current}
          name="current"
          label="Current password"
          type="password"
          autoComplete="current-password"
        />
        <Field
          formId={id}
          error={fields.username}
          name="username"
          label="New username"
          type="text"
          autoComplete="username"
          hint="1 to 32 characters. Keep the same one if you only want a new password."
          defaultValue={shownUsername}
        />
        <Field
          formId={id}
          error={fields.password}
          name="password"
          label="New password"
          type="password"
          autoComplete="new-password"
          hint={`At least ${MIN} characters, and not "admin".`}
        />
        <Field
          formId={id}
          error={fields.repeat}
          name="repeat"
          label="Repeat new password"
          type="password"
          autoComplete="new-password"
        />
        {state.ok === false && (
          <p className="ad-error" role="alert" style={{ margin: 0 }}>
            {state.error}
          </p>
        )}
        {state.ok === true && (
          <p className="ad-okbox" role="status" style={{ margin: 0 }}>
            {state.message}
          </p>
        )}
        <div>
          <button className="ad-btn ad-btn-primary" type="submit" disabled={pending}>
            {pending ? "Saving…" : "Save username and password"}
          </button>
        </div>
      </form>

      <h2 className="ad-account-h2">Forgot the password?</h2>
      <p className="ad-note">
        On the computer that runs Encore, delete the file{" "}
        <code className="ad-account-path">{file}</code>. The sign-in goes back to admin / admin (at
        home only); then choose a new password here.
      </p>
    </section>
  );
}
