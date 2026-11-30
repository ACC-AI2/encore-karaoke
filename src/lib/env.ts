/**
 * Public (client-safe) environment. Safe to import from client components.
 * Server-only values live in `./env.server.ts`, which refuses to load in client code.
 *
 * Every value is optional so the app builds and runs before the Supabase
 * project exists. Check `isSupabaseConfigured` before creating a client.
 * A value that is set but malformed (e.g. a URL that isn't one) throws, with
 * the variable name but never its value.
 */
import { z } from "zod";

/** Treats unset and empty (`FOO=` in .env.local) the same: absent. */
export const optionalString = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.string().trim().min(1).optional(),
);

const optionalUrl = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.url().optional(),
);

const publicSchema = z.object({
  NEXT_PUBLIC_SUPABASE_URL: optionalUrl,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: optionalString,
  NEXT_PUBLIC_APP_URL: optionalUrl,
});

export type PublicEnv = z.infer<typeof publicSchema>;

export function formatEnvError(error: z.ZodError, scope: string): Error {
  const names = [...new Set(error.issues.map((i) => i.path.join(".")))];
  return new Error(
    `Invalid ${scope} environment variable(s): ${names.join(", ")}. See .env.example.`,
  );
}

export function parsePublicEnv(source: Record<string, string | undefined>): PublicEnv {
  const result = publicSchema.safeParse(source);
  if (!result.success) throw formatEnvError(result.error, "public");
  return result.data;
}

// NEXT_PUBLIC_* values are inlined into the client bundle only when referenced
// literally as process.env.NAME, so list them one by one (no spreading process.env).
export const publicEnv: PublicEnv = parsePublicEnv({
  NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
  NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
});

export function hasSupabaseConfig(env: PublicEnv): boolean {
  return Boolean(env.NEXT_PUBLIC_SUPABASE_URL && env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY);
}

/** True once both the Supabase URL and publishable key are set. */
export const isSupabaseConfigured: boolean = hasSupabaseConfig(publicEnv);
