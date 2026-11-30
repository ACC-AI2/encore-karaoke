import { describe, expect, it } from "vitest";
import { hasSupabaseConfig, parsePublicEnv } from "@/lib/env";

describe("parsePublicEnv", () => {
  it("treats missing and empty values as absent", () => {
    const env = parsePublicEnv({ NEXT_PUBLIC_SUPABASE_URL: "", NEXT_PUBLIC_APP_URL: undefined });
    expect(env.NEXT_PUBLIC_SUPABASE_URL).toBeUndefined();
    expect(hasSupabaseConfig(env)).toBe(false);
  });

  it("is configured once URL and publishable key are both set", () => {
    const env = parsePublicEnv({
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
    });
    expect(hasSupabaseConfig(env)).toBe(true);
  });

  it("rejects a malformed URL, naming the variable but not the value", () => {
    expect(() => parsePublicEnv({ NEXT_PUBLIC_SUPABASE_URL: "not-a-url" })).toThrow(
      /NEXT_PUBLIC_SUPABASE_URL/,
    );
    expect(() => parsePublicEnv({ NEXT_PUBLIC_SUPABASE_URL: "not-a-url" })).not.toThrow(
      /not-a-url/,
    );
  });
});
