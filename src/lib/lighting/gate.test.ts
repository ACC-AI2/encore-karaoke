// @vitest-environment node
import { describe, expect, it } from "vitest";
import { SafetyGate, type GateContext } from "./gate";
import { checkMembership, type Membership } from "./membership";
import { parseRoles } from "./roles";
import { exampleRoles } from "./testing/fixtures";
import type { Command, Frame } from "./types";

const free: GateContext = { busy: () => false, haReady: true };
/** Checked, nothing in any group or scene. */
const CHECKED: Membership = { members: new Map(), refused: new Map() };

const cmd = (
  entity: string,
  data: Command["data"] = { brightness: 100 },
  target = entity,
): Command => ({
  entity,
  target,
  domain: target.startsWith("scene.") ? "scene" : "light",
  service: "turn_on",
  data,
});
const frame = (at: number, commands: Command[], flash?: Frame["flash"]): Frame => ({
  at,
  commands,
  label: "t",
  ...(flash ? { flash } : {}),
});

const DV = "light.tv_backlight";
const PERM = "light.garden";

describe("SafetyGate", () => {
  it("never passes a denied light, whatever the frame or roles say", () => {
    const logs: string[] = [];
    // Even a roles object built by hand to allow it (bypassing the parser) is refused.
    const roles = parseRoles({
      lights: [{ entity: "light.office_backlight", role: "leave_alone" }],
      deny: ["light.office_backlight"],
    });
    const forged = {
      ...roles,
      active: [{ ...roles.entries[0], role: "accent" as const }],
      allowedTargets: new Set(["light.office_backlight"]),
    };
    const gate = new SafetyGate({
      membership: CHECKED,
      roles: forged,
      noFlash: false,
      log: (l) => logs.push(l),
    });
    expect(gate.admit(frame(0, [cmd("light.office_backlight")]), 0, free)).toEqual([]);
    expect(
      gate.admit(
        frame(10_000, [cmd("light.office_backlight")], { id: "f", phase: "on" }),
        10_000,
        free,
      ),
    ).toEqual([]);
    expect(gate.drain(20_000, free)).toEqual([]);
    expect(gate.counters.dropped.denied).toBe(2);
    expect(logs.join("\n")).toMatch(/REFUSED .*office_backlight.*denied in lights\.json/);
    // A scene standing in for a listed light can't smuggle it in either.
    const g2 = new SafetyGate({
      membership: CHECKED,
      roles: exampleRoles(),
      noFlash: true,
    });
    expect(g2.admit(frame(0, [cmd(DV, {}, "light.office_backlight")]), 0, free)).toEqual([]);
  });

  it("refuses lights and scenes not in the roles file (and leave_alone ones), logging once", () => {
    const logs: string[] = [];
    const gate = new SafetyGate({
      membership: CHECKED,
      roles: exampleRoles(),
      noFlash: true,
      log: (l) => logs.push(l),
    });
    for (let i = 0; i < 5; i++)
      expect(
        gate.admit(
          frame(i * 5000, [
            cmd("light.kitchen"),
            cmd("light.driveway"),
            cmd(DV, {}, "scene.unlisted"),
          ]),
          i * 5000,
          free,
        ),
      ).toEqual([]);
    expect(gate.counters.dropped.unlisted).toBe(15);
    expect(logs).toHaveLength(3);
  });

  it("the backlight takes at most 10 commands a minute under a burst, and only ever the latest look", () => {
    const gate = new SafetyGate({
      membership: CHECKED,
      roles: exampleRoles(),
      noFlash: true,
    });
    const sent: { at: number; b: number }[] = [];
    // 100 changes, one every 500 ms, for 50 s; then quiet for two minutes.
    for (let t = 0; t <= 170_000; t += 250) {
      const out =
        t < 50_000 && t % 500 === 0
          ? gate.admit(frame(t, [cmd(DV, { brightness: t / 500 })]), t, free)
          : gate.drain(t, free);
      for (const c of out) sent.push({ at: t, b: c.data.brightness! });
    }
    for (const s of sent) {
      const inWindow = sent.filter((x) => x.at > s.at - 60_000 && x.at <= s.at);
      expect(inWindow.length).toBeLessThanOrEqual(10);
    }
    // min_interval_seconds 3: never two changes closer than that.
    for (let i = 1; i < sent.length; i++)
      expect(sent[i].at - sent[i - 1].at).toBeGreaterThanOrEqual(3000);
    // No backlog: the queue held one change at a time, and the last one sent is the last asked for.
    expect(sent.at(-1)!.b).toBe(99);
    expect(sent.length).toBeLessThanOrEqual(11);
    expect(gate.hasPending()).toBe(false);
    expect(gate.counters.replaced).toBeGreaterThan(80);
  });

  it("flashes: at most 3 a second across all lights; a dropped flash takes its off frame with it", () => {
    const roles = parseRoles({
      lights: [
        { entity: "light.a", role: "accent", max_per_minute: 120 },
        { entity: "light.b", role: "accent", max_per_minute: 120 },
      ],
    });
    const gate = new SafetyGate({
      membership: CHECKED,
      roles,
      noFlash: false,
      globalPerSecond: 100,
      globalPerMinute: 1000,
    });
    const ons: number[] = [];
    const sentIds: string[] = [];
    // Ask for 10 flashes a second for 3 seconds (on at t, off at t + 50).
    for (let k = 0; k < 30; k++) {
      const t = k * 100;
      const id = `f${k}`;
      const on = gate.admit(
        frame(t, [cmd("light.a"), cmd("light.b")], { id, phase: "on" }),
        t,
        free,
      );
      if (on.length) {
        ons.push(t);
        sentIds.push(id);
      }
      const off = gate.admit(
        frame(t + 50, [cmd("light.a"), cmd("light.b")], { id, phase: "off" }),
        t + 50,
        free,
      );
      expect(off.length > 0).toBe(on.length > 0);
    }
    for (const t of ons)
      expect(ons.filter((u) => u >= t && u < t + 1000).length).toBeLessThanOrEqual(3);
    expect(ons.length).toBeGreaterThanOrEqual(8);
    expect(gate.counters.dropped.flash_rate).toBeGreaterThan(0);
  });

  it("no-flash drops flash frames whole and gives every steady change at least a 1 s transition", () => {
    const gate = new SafetyGate({
      membership: CHECKED,
      roles: exampleRoles(),
      noFlash: true,
    });
    expect(gate.admit(frame(0, [cmd(PERM)], { id: "x", phase: "on" }), 0, free)).toEqual([]);
    expect(gate.counters.dropped.no_flash).toBe(1);
    const [c] = gate.admit(frame(5000, [cmd(PERM, { brightness: 10, transition: 0 })]), 5000, free);
    expect(c.data.transition).toBe(1);
  });

  it("steady_only lights never take a flash frame", () => {
    const gate = new SafetyGate({
      membership: CHECKED,
      roles: exampleRoles(),
      noFlash: false,
    });
    const out = gate.admit(
      frame(0, [cmd(DV), cmd("light.tree"), cmd(PERM)], { id: "y", phase: "on" }),
      0,
      free,
    );
    expect(out.map((c) => c.entity)).toEqual([PERM]);
    expect(gate.counters.dropped.steady_only).toBe(2);
  });

  it("global budget: 10 a second, 200 a minute", () => {
    const lights = Array.from({ length: 30 }, (_, i) => ({
      entity: `light.l${i}`,
      role: "room" as const,
      max_per_minute: 120,
    }));
    const gate = new SafetyGate({
      membership: CHECKED,
      roles: parseRoles({ lights }),
      noFlash: true,
    });
    const all = lights.map((l) => cmd(l.entity));
    expect(gate.admit(frame(0, all), 0, free)).toHaveLength(10);
    let total = 10;
    for (let t = 1000; t < 60_000; t += 1000) total += gate.admit(frame(t, all), t, free).length;
    expect(total).toBe(200);
    expect(gate.counters.dropped.global_rate ?? 0).toBe(0); // steady: waiting, not dropped
    expect(gate.hasPending()).toBe(true);
  });

  it("while Home Assistant is down or a light is busy, steady changes wait and flashes are dropped", () => {
    const gate = new SafetyGate({
      membership: CHECKED,
      roles: exampleRoles(),
      noFlash: false,
    });
    const down: GateContext = { busy: () => false, haReady: false };
    expect(gate.admit(frame(0, [cmd(DV, { brightness: 1 })]), 0, down)).toEqual([]);
    expect(gate.admit(frame(10, [cmd(DV, { brightness: 2 })]), 10, down)).toEqual([]);
    expect(gate.admit(frame(20, [cmd(PERM)], { id: "z", phase: "on" }), 20, down)).toEqual([]);
    expect(gate.counters.dropped.ha_unavailable).toBe(1);
    const busy: GateContext = { busy: (e) => e === DV, haReady: true };
    expect(gate.drain(5000, busy)).toEqual([]);
    expect(gate.drain(5000, free).map((c) => c.data.brightness)).toEqual([2]);
  });

  it("nothing passes before membership has been checked", () => {
    const logs: string[] = [];
    const gate = new SafetyGate({ roles: exampleRoles(), noFlash: true, log: (l) => logs.push(l) });
    expect(gate.admit(frame(0, [cmd(DV)]), 0, free)).toEqual([]);
    expect(gate.usable(DV)).toBe(false);
    expect(gate.counters.dropped.unverified).toBe(1);
    expect(logs).toEqual([`refused ${DV}: what it switches hasn't been checked yet`]);
    gate.setMembership(CHECKED);
    expect(gate.admit(frame(5000, [cmd(DV)]), 5000, free)).toHaveLength(1);
  });

  it("a scene call counts against the rate limit of every light in it", () => {
    const roles = parseRoles({
      lights: [
        {
          entity: "light.room",
          role: "room",
          max_per_minute: 60,
          scenes: { house_lights: "scene.all" },
        },
        { entity: "light.slow", role: "member", max_per_minute: 2, min_interval_seconds: 1 },
      ],
    });
    const scene = (s: string) => ({ entity_id: s, state: "on", attributes: {} });
    const m = checkMembership(
      roles,
      new Map([
        ["light.room", scene("light.room")],
        [
          "scene.all",
          { ...scene("scene.all"), attributes: { entity_id: ["light.room", "light.slow"] } },
        ],
      ]),
    );
    const gate = new SafetyGate({ roles, noFlash: true, membership: m });
    expect(gate.affectedEntities(cmd("light.room", {}, "scene.all"))).toEqual([
      "light.room",
      "light.slow",
    ]);
    let sent = 0;
    for (let t = 0; t < 30_000; t += 2000)
      sent += gate.admit(frame(t, [cmd("light.room", {}, "scene.all")]), t, free).length;
    expect(sent).toBe(2); // light.slow's 2 a minute, though light.room allows 60
    // ...and a call to light.room alone is not held back by light.slow.
    expect(gate.admit(frame(31_000, [cmd("light.room")]), 31_000, free)).toHaveLength(1);
    // A member in flight keeps the scene waiting.
    const busySlow: GateContext = { busy: (e) => e === "light.slow", haReady: true };
    expect(gate.drain(120_000, busySlow)).toEqual([]);
  });

  it("a refused target is dropped, and a change waiting for it goes when it is refused", () => {
    const gate = new SafetyGate({ roles: exampleRoles(), noFlash: true, membership: CHECKED });
    const down: GateContext = { busy: () => false, haReady: false };
    gate.admit(frame(0, [cmd(DV)]), 0, down);
    expect(gate.pendingFor(DV)).toBeDefined();
    gate.setMembership({ members: new Map(), refused: new Map([[DV, "a test reason"]]) });
    expect(gate.pendingFor(DV)).toBeUndefined();
    expect(gate.admit(frame(1000, [cmd(DV)]), 1000, free)).toEqual([]);
    expect(gate.counters.dropped.refused).toBe(1);
    expect(gate.usable(DV)).toBe(false);
    expect(gate.usable(PERM)).toBe(true);
  });
});
