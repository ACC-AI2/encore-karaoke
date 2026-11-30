import { describe, expect, it } from "vitest";
import { AttemptLimiter } from "./limiter";

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}
const PUBLIC = { global: true };
const DIRECT = { global: false };

describe("AttemptLimiter", () => {
  it("blocks an address after its failures, until the oldest leaves the window", () => {
    const c = clock();
    const lim = new AttemptLimiter({ perIp: 3, global: 100, windowMs: 60_000, now: c.now });
    for (let i = 0; i < 3; i++) {
      expect(lim.check("1.1.1.1", DIRECT).allowed).toBe(true);
      lim.fail("1.1.1.1", DIRECT);
      c.advance(1000);
    }
    const blocked = lim.check("1.1.1.1", DIRECT);
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) expect(blocked.retryAfterMs).toBe(57_000);
    expect(lim.check("2.2.2.2", DIRECT).allowed).toBe(true); // other addresses unaffected
    c.advance(57_000);
    expect(lim.check("1.1.1.1", DIRECT).allowed).toBe(true);
  });

  it("a success clears that address's failures", () => {
    const lim = new AttemptLimiter({ perIp: 2, now: clock().now });
    lim.fail("1.1.1.1", DIRECT);
    lim.succeed("1.1.1.1");
    lim.fail("1.1.1.1", DIRECT);
    expect(lim.check("1.1.1.1", DIRECT).allowed).toBe(true);
  });

  it("caps public failures across all addresses, so many addresses don't help", () => {
    const c = clock();
    const lim = new AttemptLimiter({ perIp: 5, global: 10, windowMs: 60_000, now: c.now });
    for (let i = 0; i < 10; i++) lim.fail(`10.0.0.${i}`, PUBLIC);
    expect(lim.check("10.0.0.99", PUBLIC).allowed).toBe(false);
    c.advance(60_001);
    expect(lim.check("10.0.0.99", PUBLIC).allowed).toBe(true);
  });

  it("a public flood never locks out a direct (home) sign-in", () => {
    const lim = new AttemptLimiter({ perIp: 5, global: 10, now: clock().now });
    for (let i = 0; i < 500; i++) lim.fail(`203.0.113.${i % 250}`, PUBLIC);
    expect(lim.check("203.0.113.251", PUBLIC).allowed).toBe(false);
    expect(lim.check("192.168.1.20", DIRECT).allowed).toBe(true);
  });

  it("direct failures don't count toward the public cap", () => {
    const lim = new AttemptLimiter({ perIp: 1000, global: 3, now: clock().now });
    for (let i = 0; i < 50; i++) lim.fail(`192.168.1.${i}`, DIRECT);
    expect(lim.check("198.51.100.1", PUBLIC).allowed).toBe(true);
  });

  it("forgets the stalest addresses past its size bound", () => {
    const lim = new AttemptLimiter({ perIp: 1, global: 1e9, maxKeys: 2, now: clock().now });
    lim.fail("a", DIRECT);
    lim.fail("b", DIRECT);
    lim.fail("c", DIRECT);
    expect(lim.check("a", DIRECT).allowed).toBe(true);
    expect(lim.check("c", DIRECT).allowed).toBe(false);
  });

  it("reserve() counts the attempt at once, so back-to-back reservations can't all pass", () => {
    const c = clock();
    const lim = new AttemptLimiter({ perIp: 3, now: c.now });
    const r = Array.from({ length: 10 }, () => lim.reserve("a", DIRECT));
    expect(r.filter((x) => x.allowed)).toHaveLength(3);
  });

  it("a released reservation gives the attempt back, once, in the bucket and the global cap", () => {
    const c = clock();
    const lim = new AttemptLimiter({ perIp: 2, global: 2, now: c.now });
    const a = lim.reserve("a", PUBLIC);
    const b = lim.reserve("b", PUBLIC);
    expect(lim.check("c", PUBLIC).allowed).toBe(false); // global cap of 2
    if (!a.allowed || !b.allowed) throw new Error("expected both allowed");
    a.release();
    a.release(); // twice is once
    expect(lim.check("c", PUBLIC).allowed).toBe(true);
    expect(lim.reserve("a", PUBLIC).allowed).toBe(true);
    expect(lim.check("d", PUBLIC).allowed).toBe(false);
  });

  it("succeed() clears only that key's bucket", () => {
    const c = clock();
    const lim = new AttemptLimiter({ perIp: 2, now: c.now });
    lim.fail("a", DIRECT);
    lim.fail("a", DIRECT);
    lim.fail("b", DIRECT);
    lim.fail("b", DIRECT);
    lim.succeed("a");
    expect(lim.check("a", DIRECT).allowed).toBe(true);
    expect(lim.check("b", DIRECT).allowed).toBe(false);
  });
});
