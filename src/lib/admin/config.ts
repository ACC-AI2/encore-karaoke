/**
 * Admin area configuration from the environment. ENCORE_ADMIN_SESSION_SECRET is required;
 * without it the admin area is disabled (every page shows why, every action refuses),
 * never open. The username and password are not here: they live in the credentials file
 * (./credentials.ts), whose absolute path is ENCORE_ADMIN_CREDENTIALS_FILE.
 * ENCORE_ADMIN_ALLOW_DEFAULT=1 lets admin / admin in while that file doesn't exist; it is
 * set for production only (ecosystem.config.cjs).
 * Read on each call rather than at import, so a changed .env.local takes effect on the
 * dev server's next reload and tests can pass their own environment.
 */
import { credentialsFile, defaultAllowed } from "./credentials";

export const MIN_SECRET_LENGTH = 32;

export type AdminConfig =
  | { enabled: true; secret: string; credentialsFile: string; allowDefault: boolean }
  | { enabled: false; reason: string };

export function readAdminConfig(
  env: Record<string, string | undefined> = process.env,
): AdminConfig {
  const secret = env.ENCORE_ADMIN_SESSION_SECRET?.trim() ?? "";
  if (!secret)
    return {
      enabled: false,
      reason:
        "The admin area is switched off: ENCORE_ADMIN_SESSION_SECRET is not set in .env.local.",
    };
  if (secret.length < MIN_SECRET_LENGTH)
    return {
      enabled: false,
      reason: `The admin area is switched off: ENCORE_ADMIN_SESSION_SECRET must be at least ${MIN_SECRET_LENGTH} characters (try \`openssl rand -hex 32\`).`,
    };
  const file = credentialsFile(env);
  if (!file.ok)
    return { enabled: false, reason: `The admin area is switched off: ${file.reason}.` };
  return { enabled: true, secret, credentialsFile: file.file, allowDefault: defaultAllowed(env) };
}
