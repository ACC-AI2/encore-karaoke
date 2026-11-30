// @vitest-environment node
import { systemTimeZone } from "../time-zone";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseColour, toHaBrightness } from "./colour";
import { isDenied } from "./entities";
import { parseBridgeEnv } from "./env";
import { namedScenes, parseRoles, parseRolesText, RolesFileError } from "./roles";

const example = readFileSync(
  new URL("../../../bridge/lights.example.json", import.meta.url),
  "utf8",
);

describe("roles file", () => {
  it("the committed example is valid, uses generic entities and denies nothing", () => {
    const roles = parseRolesText(example);
    expect(roles.entries.map((e) => [e.entity, e.role])).toEqual([
      ["light.tv_backlight", "backlight"],
      ["light.living_room", "room"],
      ["light.tree", "accent"],
      ["light.garden", "accent"],
      ["light.driveway", "leave_alone"],
    ]);
    const dv = roles.entries[0];
    expect(dv).toMatchObject({ maxPerMinute: 10, steadyOnly: true, duringSong: "restore" });
    expect(roles.allowedTargets.has("light.driveway")).toBe(false);
    expect(roles.allowedTargets.has("light.office_backlight")).toBe(false);
    expect(roles.denied.size).toBe(0);
  });

  it("a light on the file's deny list can't take a role", () => {
    const deny = ["light.office_backlight"];
    const denied = parseRoles({ lights: [], deny }).denied;
    expect(isDenied("light.office_backlight", denied)).toBe(true);
    expect(isDenied(" LIGHT.OFFICE_BACKLIGHT ", denied)).toBe(true);
    expect(isDenied("light.office_backlight", new Set())).toBe(false);
    for (const role of ["backlight", "room", "accent"])
      expect(() =>
        parseRoles({ lights: [{ entity: "light.office_backlight", role }], deny }),
      ).toThrow(/denied in lights\.json/);
    // Upper case is folded before the check, in both lists.
    expect(() =>
      parseRoles({
        lights: [{ entity: "LIGHT.OFFICE_BACKLIGHT", role: "accent" }],
        deny: ["Light.Office_Backlight"],
      }),
    ).toThrow(/denied in lights\.json/);
    // Listed as leave_alone it is allowed, and still never a target.
    const r = parseRoles({
      lights: [{ entity: "light.office_backlight", role: "leave_alone" }],
      deny,
    });
    expect(r.active).toEqual([]);
    expect(r.allowedTargets.size).toBe(0);
    // Without a deny entry, the same light may take a role.
    expect(
      parseRoles({ lights: [{ entity: "light.office_backlight", role: "accent" }] }).active,
    ).toHaveLength(1);
    // The deny list holds light ids only.
    expect(() => parseRoles({ lights: [], deny: ["scene.party"] })).toThrow(/deny/);
  });

  it("refuses duplicates, unknown keys, non-light entities and bad scenes", () => {
    const bad = [
      {
        lights: [
          { entity: "light.a", role: "room" },
          { entity: "light.a", role: "accent" },
        ],
      },
      { lights: [{ entity: "light.a", role: "room", colour: "red" }] },
      { lights: [{ entity: "switch.kettle", role: "room" }] },
      { lights: [{ entity: "light.a", role: "disco" }] },
      { lights: [{ entity: "light.a", role: "room", scenes: { room_open: "light.b" } }] },
      { lights: [{ entity: "light.a", role: "room", max_per_minute: 1000 }] },
      { lights: [{ entity: "light.a", role: "room", min_interval_seconds: 0.1 }] },
    ];
    for (const b of bad) expect(() => parseRoles(b)).toThrow(RolesFileError);
    expect(() => parseRolesText("{nope")).toThrow(/not JSON/);
  });

  it("defaults: 10 a minute, steady only at 20 a minute or fewer, restore during songs", () => {
    const r = parseRoles({
      lights: [
        { entity: "light.a", role: "accent" },
        { entity: "light.b", role: "accent", max_per_minute: 60 },
        { entity: "light.c", role: "backlight", max_per_minute: 60 },
        { entity: "light.d", role: "accent", max_per_minute: 10, steady_only: false },
      ],
    });
    expect(r.entries.map((e) => e.steadyOnly)).toEqual([true, false, true, false]);
    expect(r.entries[0]).toMatchObject({
      maxPerMinute: 10,
      minIntervalMs: 1000,
      duringSong: "restore",
    });
  });

  it("scenes named by a role are allowed targets; a member is tracked but never a target", () => {
    const r = parseRoles({
      lights: [
        {
          entity: "light.living_room",
          role: "room",
          scenes: { house_lights: "scene.living_room_bright", room_open: "scene.everything" },
        },
        { entity: "light.hue_lamp_1", role: "member" },
      ],
    });
    expect(namedScenes(r).sort()).toEqual(["scene.everything", "scene.living_room_bright"]);
    expect(r.allowedTargets.has("scene.everything")).toBe(true);
    expect(r.active.map((e) => e.entity)).toEqual(["light.living_room"]);
    expect(r.allowedTargets.has("light.hue_lamp_1")).toBe(false);
    expect(() =>
      parseRoles({
        lights: [{ entity: "light.office_backlight", role: "member" }],
        deny: ["light.office_backlight"],
      }),
    ).toThrow(/denied in lights\.json/);
  });
});

describe("colours", () => {
  it("reads hex and rgb(), refuses what it can't read", () => {
    expect(parseColour("#FF7AA2")).toEqual([255, 122, 162]);
    expect(parseColour("#f0a")).toEqual([255, 0, 170]);
    expect(parseColour("#ff7aa2cc")).toEqual([255, 122, 162]);
    expect(parseColour("rgb(10, 20, 30)")).toEqual([10, 20, 30]);
    expect(parseColour("rebeccapurple")).toBeNull();
    expect(parseColour("oklch(70% 0.1 200)")).toBeNull();
    expect(parseColour(null)).toBeNull();
    expect(toHaBrightness(100)).toBe(255);
    expect(toHaBrightness(20)).toBe(51);
    expect(toHaBrightness(-5)).toBe(0);
  });
});

describe("bridge env", () => {
  it("defaults: local HA, no-flash on, dry run off, trusted rooms only, 8 s interstitial, the server's zone", () => {
    const e = parseBridgeEnv({}, "/repo");
    expect(e).toEqual({
      haUrl: "http://127.0.0.1:8123",
      haToken: null,
      haTimeoutMs: 6000,
      lightsFile: "/repo/bridge/lights.json",
      stateFile: "/repo/bridge/state.json",
      noFlash: true,
      dryRun: false,
      rooms: "trusted",
      interstitialMs: 8000,
      tz: systemTimeZone(),
    });
    expect(parseBridgeEnv({ ENCORE_TZ: "Pacific/Auckland" }, "/repo").tz).toBe("Pacific/Auckland");
  });

  it("reads flags and refuses bad values by name, never echoing them", () => {
    const e = parseBridgeEnv(
      {
        ENCORE_HA_URL: "http://ha.local:8123/",
        ENCORE_HA_TOKEN: "x".repeat(40),
        ENCORE_LIGHTS_NO_FLASH: "off",
        ENCORE_LIGHTS_DRY_RUN: "1",
        ENCORE_LIGHTS_ROOMS: "trusted",
        ENCORE_LIGHTS_FILE: "/etc/encore/lights.json",
      },
      "/repo",
    );
    expect(e).toMatchObject({
      haUrl: "http://ha.local:8123",
      noFlash: false,
      dryRun: true,
      rooms: "trusted",
      lightsFile: "/etc/encore/lights.json",
    });
    const secret = "short-secret";
    expect(() => parseBridgeEnv({ ENCORE_HA_TOKEN: secret }, "/r")).toThrow(/ENCORE_HA_TOKEN/);
    try {
      parseBridgeEnv({ ENCORE_HA_TOKEN: secret }, "/r");
    } catch (err) {
      expect(String(err)).not.toContain(secret);
    }
    expect(() => parseBridgeEnv({ ENCORE_HA_URL: "ftp://x" }, "/r")).toThrow(/ENCORE_HA_URL/);
    expect(() => parseBridgeEnv({ ENCORE_LIGHTS_NO_FLASH: "maybe" }, "/r")).toThrow(
      /ENCORE_LIGHTS_NO_FLASH/,
    );
    expect(() => parseBridgeEnv({ ENCORE_TZ: "Mars/Olympus" }, "/r")).toThrow(/ENCORE_TZ/);
  });

  it("rooms: trusted by default, the old 'auto' means trusted, 'any' only when asked", () => {
    expect(parseBridgeEnv({ ENCORE_LIGHTS_ROOMS: "auto" }, "/r").rooms).toBe("trusted");
    expect(parseBridgeEnv({ ENCORE_LIGHTS_ROOMS: "any" }, "/r").rooms).toBe("any");
    expect(() => parseBridgeEnv({ ENCORE_LIGHTS_ROOMS: "everyone" }, "/r")).toThrow(
      /ENCORE_LIGHTS_ROOMS/,
    );
  });
});
