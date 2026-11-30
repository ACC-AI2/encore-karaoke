/**
 * One line in the server log at start: which admin sign-in file this server uses and
 * whether the default admin / admin is in force. Never the file's contents.
 */
import { readAdminConfig } from "./config";
import { loadCredentials } from "./credentials";

export async function adminStartupLine(
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const config = readAdminConfig(env);
  if (!config.enabled) return `[admin] ${config.reason}`;
  const c = await loadCredentials(config.credentialsFile);
  const state =
    c.kind === "custom"
      ? "a password is set"
      : c.kind === "broken"
        ? "the file is damaged: the admin area is off"
        : config.allowDefault
          ? "no file: the default admin / admin is ACTIVE (home addresses only)"
          : "no file and ENCORE_ADMIN_ALLOW_DEFAULT is off: the admin area is off";
  return `[admin] sign-in file ${config.credentialsFile}: ${state}`;
}
