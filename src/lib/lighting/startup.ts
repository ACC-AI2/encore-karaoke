/**
 * Should the bridge run, or idle with one clear line? Pure, so it is tested.
 *
 * Idling (sleeping until restarted) rather than exiting suits PM2: an exit, even
 * with code 0, is restarted by `autorestart` straight away, which would spin and
 * fill the log; a sleeping process costs ~40 MB and nothing else, and
 * `pm2 restart encore-bridge` after adding the token picks the config up.
 */
import type { Roles } from "./roles";

export type Startup = { run: true } | { run: false; reason: string };

export function decideStartup(input: {
  haToken: string | null;
  dryRun: boolean;
  supabaseConfigured: boolean;
  lightsFile: string;
  /** Parsed roles, the error that stopped parsing, or null for no file. */
  roles: Roles | Error | null;
}): Startup {
  const { roles } = input;
  if (!input.haToken && !input.dryRun)
    return {
      run: false,
      reason:
        "ENCORE_HA_TOKEN is not set: lighting is off (the party runs without it). Add the token to .env.local and restart encore-bridge.",
    };
  if (roles === null)
    return {
      run: false,
      reason: `no roles file at ${input.lightsFile}: copy bridge/lights.example.json there, check it with pnpm bridge --list-entities, then restart`,
    };
  if (roles instanceof Error)
    return { run: false, reason: `${roles.message} (${input.lightsFile})` };
  if (roles.active.length === 0)
    return { run: false, reason: `${input.lightsFile} gives no light a role: nothing to do` };
  if (!input.supabaseConfigured)
    return {
      run: false,
      reason:
        "NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SECRET_KEY is not set: no rooms to follow (try pnpm bridge --test-cue)",
    };
  return { run: true };
}
