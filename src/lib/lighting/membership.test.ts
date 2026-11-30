// @vitest-environment node
import { describe, expect, it } from "vitest";
import { checkMembership, describeChange, unverifiedMembership } from "./membership";
import { parseRoles } from "./roles";
import type { HaState } from "./snapshot";

const roles = parseRoles({
  lights: [
    {
      entity: "light.living_room",
      role: "room",
      scenes: { house_lights: "scene.bright", room_open: "scene.party" },
    },
    { entity: "light.hue_1", role: "member" },
    { entity: "light.hue_2", role: "member" },
    { entity: "light.tree", role: "accent" },
    { entity: "light.porch", role: "leave_alone" },
  ],
  deny: ["light.office_backlight"],
});

const st = (id: string, members?: string[]): [string, HaState] => [
  id,
  { entity_id: id, state: "on", attributes: members ? { entity_id: members } : {} },
];

describe("checkMembership", () => {
  it("plain lights and groups of listed lamps pass; the group's lamps are recorded", () => {
    const m = checkMembership(
      roles,
      new Map([
        st("light.living_room", ["light.hue_1", "light.hue_2"]),
        st("light.tree"),
        st("scene.bright", ["light.living_room", "light.hue_1"]),
        st("scene.party", ["light.tree"]),
      ]),
    );
    expect(m.refused).toEqual(new Map());
    expect(m.members.get("light.living_room")).toEqual(["light.hue_1", "light.hue_2"]);
    expect(m.members.get("scene.bright")).toEqual(["light.living_room", "light.hue_1"]);
    expect(m.members.has("light.tree")).toBe(false);
  });

  it("a light group containing light.office_backlight is refused", () => {
    const m = checkMembership(
      roles,
      new Map([
        st("light.living_room", ["light.hue_1", "LIGHT.OFFICE_BACKLIGHT"]),
        st("light.tree"),
      ]),
    );
    expect(m.refused.get("light.living_room")).toMatch(
      /light\.office_backlight \(denied in lights\.json/,
    );
  });

  it("a scene with a member the roles file doesn't list (or lists as leave_alone) is refused", () => {
    const m = checkMembership(
      roles,
      new Map([
        st("light.living_room"),
        st("light.tree"),
        st("scene.bright", ["light.living_room", "light.kitchen"]),
        st("scene.party", ["light.tree", "light.porch"]),
      ]),
    );
    expect(m.refused.get("scene.bright")).toMatch(
      /light\.kitchen, which the roles file doesn't list/,
    );
    expect(m.refused.get("scene.party")).toMatch(/light\.porch/);
  });

  it("a scene with no member list, or not in Home Assistant, is refused", () => {
    const m = checkMembership(
      roles,
      new Map<string, HaState | null>([
        st("light.living_room"),
        st("light.tree"),
        st("scene.bright"),
        ["scene.party", null],
      ]),
    );
    expect(m.refused.get("scene.bright")).toMatch(/lists no lights/);
    expect(m.refused.get("scene.party")).toMatch(/not in Home Assistant/);
    expect(m.refused.has("light.living_room")).toBe(false);
  });

  it("with nothing to read (dry run, no token) every scene is refused, no light is", () => {
    const m = unverifiedMembership(roles);
    expect([...m.refused.keys()].sort()).toEqual(["scene.bright", "scene.party"]);
  });

  it("describeChange: one line per new refusal and per target that checks out again", () => {
    const ok = checkMembership(
      roles,
      new Map([
        st("light.living_room"),
        st("light.tree"),
        st("scene.bright", ["light.tree"]),
        st("scene.party", ["light.tree"]),
      ]),
    );
    const bad = checkMembership(
      roles,
      new Map([
        st("light.living_room"),
        st("light.tree"),
        st("scene.bright", ["light.tree", "light.x"]),
        st("scene.party", ["light.tree"]),
      ]),
    );
    expect(describeChange(null, ok)).toEqual([]);
    expect(describeChange(ok, bad)).toEqual([
      "refusing scene.bright: it includes light.x, which the roles file doesn't list",
    ]);
    expect(describeChange(bad, bad)).toEqual([]);
    expect(describeChange(bad, ok)).toEqual(["scene.bright checks out now; using it again"]);
  });
});
