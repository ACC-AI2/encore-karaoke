/**
 * A fake Home Assistant for tests: a real HTTP server on an ephemeral port
 * (127.0.0.1 only) that speaks the bits of the REST API the bridge uses,
 * records every request, and can be told to misbehave.
 *
 *   mode "ok"     answers like HA: service calls update its states
 *   mode "slow"   answers after `delayMs`
 *   mode "down"   drops the connection (the client sees a network error)
 *   mode "401"    refuses the token
 *   mode "500"    internal server error
 *
 * Tests only. Never point it at, or copy it from, the real Home Assistant.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { HaState } from "../snapshot";

export type FakeMode = "ok" | "slow" | "down" | "401" | "500";

export interface FakeCall {
  method: string;
  path: string;
  /** Parsed JSON body of a POST. */
  body: Record<string, unknown> | null;
  auth: string | null;
  /** ms since the server started. */
  t: number;
  /** What the fake did with it. */
  answered: FakeMode;
}

export interface FakeHa {
  url: string;
  token: string;
  calls: FakeCall[];
  states: Map<string, HaState>;
  mode: FakeMode;
  delayMs: number;
  /** POSTs to /api/services/... only. */
  serviceCalls(): FakeCall[];
  /** Service calls that named this entity. */
  callsFor(entity: string): FakeCall[];
  close(): Promise<void>;
}

export const FAKE_TOKEN = "fake-long-lived-token-for-tests-only-0123456789";

/** The example entities as the fake knows them (shapes like HA 2026.11). */
export function homeStates(): HaState[] {
  const light = (
    id: string,
    name: string,
    state: "on" | "off",
    attrs: Record<string, unknown> = {},
  ): HaState => ({
    entity_id: id,
    state,
    attributes: {
      friendly_name: name,
      supported_color_modes: ["rgb", "color_temp"],
      ...attrs,
    },
  });
  return [
    light("light.tv_backlight", "TV backlight", "on", {
      color_mode: "rgb",
      brightness: 200,
      rgb_color: [255, 255, 255],
      effect: "Video",
      effect_list: ["Video", "Music", "Sunrise"],
    }),
    light("light.office_backlight", "Office backlight", "on", {
      color_mode: "rgb",
      brightness: 180,
      rgb_color: [10, 20, 30],
    }),
    light("light.living_room", "Living room", "on", {
      color_mode: "color_temp",
      brightness: 150,
      color_temp_kelvin: 2700,
    }),
    light("light.tree", "Christmas Tree", "off"),
    light("light.garden", "Permanent Lights Pro", "on", {
      color_mode: "rgb",
      brightness: 90,
      rgb_color: [255, 120, 0],
    }),
    light("light.driveway", "Driveway", "off"),
    {
      entity_id: "scene.living_room_bright",
      state: "2026-11-28T10:00:00+00:00",
      attributes: { friendly_name: "Living Room Bright" },
    },
    {
      entity_id: "scene.everything",
      state: "2026-11-28T10:00:00+00:00",
      attributes: {
        friendly_name: "Everything",
        entity_id: ["light.living_room", "light.office_backlight"],
      },
    },
  ];
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export async function startFakeHa(initial: HaState[] = homeStates()): Promise<FakeHa> {
  const started = Date.now();
  const states = new Map(initial.map((s) => [s.entity_id, structuredClone(s)]));
  const fake: Partial<FakeHa> & { calls: FakeCall[] } = {
    calls: [],
    states,
    mode: "ok",
    delayMs: 0,
    token: FAKE_TOKEN,
  };

  const send = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(text);
  };

  const server: Server = createServer(async (req, res) => {
    const path = req.url ?? "/";
    const raw = req.method === "POST" ? await readBody(req) : "";
    let body: Record<string, unknown> | null = null;
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      body = null;
    }
    const mode = fake.mode!;
    fake.calls.push({
      method: req.method ?? "GET",
      path,
      body,
      auth: req.headers.authorization ?? null,
      t: Date.now() - started,
      answered: mode,
    });
    if (mode === "down") {
      req.socket.destroy();
      return;
    }
    if (mode === "slow") await new Promise((r) => setTimeout(r, fake.delayMs));
    if (mode === "401" || req.headers.authorization !== `Bearer ${FAKE_TOKEN}`)
      return send(res, 401, { message: "Unauthorized" });
    if (mode === "500") return send(res, 500, { message: "Internal Server Error" });

    if (req.method === "GET" && path === "/api/")
      return send(res, 200, { message: "API running." });
    if (req.method === "GET" && path === "/api/states") return send(res, 200, [...states.values()]);
    const m = /^\/api\/states\/([a-z_]+\.[a-z0-9_]+)$/.exec(path);
    if (req.method === "GET" && m) {
      const s = states.get(m[1]);
      return s ? send(res, 200, s) : send(res, 404, { message: "Entity not found." });
    }
    const svc = /^\/api\/services\/(light|scene)\/(turn_on|turn_off)$/.exec(path);
    if (req.method === "POST" && svc) {
      const id = typeof body?.entity_id === "string" ? body.entity_id : null;
      const s = id ? states.get(id) : undefined;
      if (!id || !s) return send(res, 400, { message: `Entity ${id} not found` });
      if (svc[1] === "light") {
        if (svc[2] === "turn_off") s.state = "off";
        else {
          s.state = "on";
          for (const k of ["brightness", "rgb_color", "effect", "color_temp_kelvin"])
            if (body && k in body) s.attributes[k] = body[k];
          if (body?.rgb_color) s.attributes.color_mode = "rgb";
          else if (body?.color_temp_kelvin) s.attributes.color_mode = "color_temp";
        }
      }
      return send(res, 200, [s]);
    }
    send(res, 404, { message: "Not found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  fake.url = `http://127.0.0.1:${port}`;
  fake.serviceCalls = () => fake.calls.filter((c) => c.path.startsWith("/api/services/"));
  fake.callsFor = (entity) => fake.serviceCalls!().filter((c) => c.body?.entity_id === entity);
  fake.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return fake as FakeHa;
}
