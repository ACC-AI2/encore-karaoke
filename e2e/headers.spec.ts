import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { LOCALHOST } from "./e2e-env";
import { cdgFixture, silentAudio } from "../src/lib/library/fixtures";

/**
 * Security headers and the CSP, against the dev server (always) and the production
 * server when ENCORE_PROD_URL is set:
 *
 *   ENCORE_PROD_URL=http://localhost:4003 pnpm exec playwright test e2e/headers.spec.ts
 *
 * Header values come from next.config.ts; the tunnel-only admin 404 from src/proxy.ts.
 */

function envFile(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (const line of readFileSync(join(process.cwd(), ".env.local"), "utf8").split("\n")) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {
    // No .env.local (CI): the Supabase check below is skipped.
  }
  return out;
}

const env = { ...envFile(), ...process.env };
const TARGETS = [
  // By name, as the TV is opened (party.spec.ts does the same).
  { name: "dev", url: LOCALHOST, prod: false },
  ...(process.env.ENCORE_PROD_URL
    ? [{ name: "prod", url: process.env.ENCORE_PROD_URL, prod: true }]
    : []),
];

function directives(csp: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const part of csp.split(";")) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) out.set(name, values);
  }
  return out;
}

/** Collects CSP violations and header complaints the page logs. */
async function watchCsp(page: Page) {
  const problems: string[] = [];
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) =>
      console.log(
        `__CSP__ ${e.effectiveDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`,
      ),
    );
  });
  page.on("console", (msg) => {
    const t = msg.text();
    if (t.startsWith("__CSP__ ") || /Content Security Policy|Permissions-Policy header/i.test(t))
      problems.push(t);
  });
  return problems;
}

for (const target of TARGETS) {
  test.describe(`security headers (${target.name})`, () => {
    test.use({ baseURL: target.url });

    test("every page and API answer carries the headers", async ({ request }) => {
      const answers = [
        await request.get("/"),
        await request.get("/tv"),
        await request.get("/join"),
        await request.get("/admin/login"),
        await request.post("/api/songs/resolve", { data: {} }),
      ];
      for (const res of answers) {
        const h = res.headers();
        const where = new URL(res.url()).pathname;
        expect(h["content-security-policy"], where).toBeTruthy();
        expect(h["referrer-policy"], where).toBe("strict-origin-when-cross-origin");
        expect(h["x-content-type-options"], where).toBe("nosniff");
        expect(h["x-frame-options"], where).toBe("DENY");
        expect(h["x-powered-by"], where).toBeUndefined();
        const pp = h["permissions-policy"] ?? "";
        expect(pp, where).toContain('autoplay=(self "https://www.youtube.com"');
        expect(pp, where).toContain("screen-wake-lock=(self)");
        expect(pp, where).toContain("camera=()");
      }
      for (const res of answers.slice(3)) expect(res.headers()["cache-control"]).toBe("no-store");
    });

    test("the CSP allows what Encore loads, and little else", async ({ request }) => {
      const csp = directives((await request.get("/")).headers()["content-security-policy"]);
      expect(csp.get("default-src")).toEqual(["'self'"]);
      expect(csp.get("object-src")).toEqual(["'none'"]);
      expect(csp.get("base-uri")).toEqual(["'self'"]);
      expect(csp.get("form-action")).toEqual(["'self'"]);
      expect(csp.get("frame-ancestors")).toEqual(["'none'"]);
      expect(csp.get("script-src")).toEqual(
        expect.arrayContaining(["'self'", "https://www.youtube.com", "https://s.ytimg.com"]),
      );
      expect(csp.get("frame-src")).toEqual(
        expect.arrayContaining(["https://www.youtube.com", "https://www.youtube-nocookie.com"]),
      );
      expect(csp.get("img-src")).toContain("https://i.ytimg.com");
      if (target.prod) expect(csp.get("script-src")).not.toContain("'unsafe-eval'");
      // blob: media is for the dev mock's library songs only (src/lib/security-headers.ts).
      if (target.prod) {
        expect(csp.get("media-src")).toEqual(["'self'"]);
        expect(csp.get("connect-src")).not.toContain("blob:");
      } else {
        expect(csp.get("media-src")).toEqual(["'self'", "blob:"]);
        expect(csp.get("connect-src")).toContain("blob:");
      }
      // Not on plain-HTTP origins (it would break same-origin loads on the LAN)...
      expect(csp.has("upgrade-insecure-requests")).toBe(false);
      // ...only behind the tunnel, which says the visitor used https.
      const https = await request.get("/", { headers: { "x-forwarded-proto": "https" } });
      expect(https.headers()["content-security-policy"]).toContain("upgrade-insecure-requests");

      const supabase = env.NEXT_PUBLIC_SUPABASE_URL;
      if (supabase) {
        const u = new URL(supabase);
        const ws = `${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}`;
        expect(csp.get("connect-src")).toEqual(expect.arrayContaining([u.origin, ws]));
      }
    });

    test("admin through the tunnel is a real 404, unless ENCORE_ADMIN_PUBLIC", async ({
      request,
    }) => {
      test.skip(
        /^(1|true|yes|on)$/i.test(env.ENCORE_ADMIN_PUBLIC ?? ""),
        "ENCORE_ADMIN_PUBLIC is on",
      );
      for (const path of ["/admin", "/admin/login"]) {
        const res = await request.get(path, {
          headers: { "cf-connecting-ip": "203.0.113.7" },
          maxRedirects: 0,
        });
        expect(res.status(), path).toBe(404);
        expect(res.headers()["cache-control"], path).toBe("no-store");
      }
      // Direct (LAN, Tailscale) requests still reach the sign-in page.
      expect((await request.get("/admin/login")).status()).toBe(200);
    });

    test("dev: the mock's blob: library media loads in <audio> and fetch", async ({ page }) => {
      test.skip(target.prod, "production does not allow blob: media");
      const problems = await watchCsp(page);
      await page.goto("/tv");
      const audio = silentAudio(1);
      const result = await page.evaluate(
        async ({ audioBytes, type, cdgBytes }) => {
          const audioUrl = URL.createObjectURL(new Blob([new Uint8Array(audioBytes)], { type }));
          const cdgUrl = URL.createObjectURL(new Blob([new Uint8Array(cdgBytes)]));
          const el = new Audio();
          const duration = await new Promise<number>((resolve, reject) => {
            el.addEventListener("loadedmetadata", () => resolve(el.duration), { once: true });
            el.addEventListener("error", () => reject(new Error(`media error ${el.error?.code}`)), {
              once: true,
            });
            el.src = audioUrl;
          });
          const fetched = (await (await fetch(cdgUrl)).arrayBuffer()).byteLength;
          return { duration, fetched };
        },
        {
          audioBytes: Array.from(audio.bytes),
          type: audio.type,
          cdgBytes: Array.from(cdgFixture(1)),
        },
      );
      expect(Math.abs(result.duration - 1)).toBeLessThan(0.2);
      expect(result.fetched).toBe(300 * 24);
      expect(problems).toEqual([]);
    });

    test("no CSP violations on the main pages", async ({ page }) => {
      const problems = await watchCsp(page);
      for (const path of ["/", "/tv", "/join", "/admin/login"]) {
        await page.goto(path);
        await page.waitForLoadState("networkidle");
      }
      expect(problems).toEqual([]);
    });
  });
}
