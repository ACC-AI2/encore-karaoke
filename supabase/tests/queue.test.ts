// @vitest-environment node
/** add_to_queue, remove_queue_item, move_queue_item. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  expectError,
  freshDb,
  hostAs,
  insertVideos,
  joinAs,
  makeRoom,
  newUser,
  type TestDb,
  videoId,
} from "./harness";

let db: TestDb;
const vids: string[] = [];
let blocked: string;

beforeAll(async () => {
  db = await freshDb();
  for (let i = 0; i < 40; i++) vids.push(videoId("q"));
  blocked = videoId("x");
  await insertVideos(db, [
    ...vids.map((v, i) => ({ video_id: v, raw_title: `Song ${i} (Karaoke)`, song: `Song ${i}` })),
    { video_id: blocked, raw_title: "Blocked (Karaoke)", song: "Blocked", embeddable: false },
  ]);
}, 30_000);
afterAll(async () => {
  await db?.close();
});

type Item = {
  id: string;
  position: string;
  status: string;
  participant_id: string;
  singer_name: string;
};

async function add(user: string, roomId: string, video: string) {
  const [item] = await db.rpc<Item>(user, "add_to_queue", { p_room_id: roomId, p_video_id: video });
  return item;
}

async function order(roomId: string) {
  return db.sql<{ id: string; position: string }>(
    `select id, position from public.queue_items
      where room_id = $1 and status = 'queued' order by position, created_at, id`,
    [roomId],
  );
}

const hostOf = (code: string, hostKey: string) => hostAs(db, code, hostKey);

describe("add_to_queue", () => {
  it("appends with increasing positions and the singer's name", async () => {
    const { code, roomId } = await makeRoom(db);
    const ann = await joinAs(db, code, "Ann");
    const a = await add(ann.user, roomId, vids[0]);
    const b = await add(ann.user, roomId, vids[1]);
    expect(a).toMatchObject({
      status: "queued",
      participant_id: ann.participantId,
      singer_name: "Ann",
    });
    expect(Number(b.position)).toBeGreaterThan(Number(a.position));
  });

  it("works in the lobby, before the room opens", async () => {
    const { code, roomId } = await makeRoom(db);
    const ann = await joinAs(db, code, "Ann");
    expect((await add(ann.user, roomId, vids[0])).status).toBe("queued");
  });

  it("refuses guests in a locked room but not host or tv", async () => {
    const { code, roomId, tv, hostKey } = await makeRoom(db);
    const ann = await joinAs(db, code, "Ann");
    const host = await hostOf(code, hostKey);
    await db.rpc(tv, "set_locked", { p_room_id: roomId, p_locked: true });
    await expectError(add(ann.user, roomId, vids[0]), "room_locked");
    expect((await add(host, roomId, vids[0])).status).toBe("queued");
    expect((await add(tv, roomId, vids[1])).status).toBe("queued");
    await db.rpc(host, "set_locked", { p_room_id: roomId, p_locked: false });
    expect((await add(ann.user, roomId, vids[2])).status).toBe("queued");
  });

  it("refuses unknown and non-embeddable videos", async () => {
    const { code, roomId } = await makeRoom(db);
    const ann = await joinAs(db, code, "Ann");
    await expectError(add(ann.user, roomId, "nope0000000"), "song_not_found");
    await expectError(add(ann.user, roomId, ""), "song_not_found");
    await expectError(add(ann.user, roomId, blocked), "not_embeddable");
  });

  it("refuses the same singer queuing the same video twice while it waits", async () => {
    const { code, roomId, tv } = await makeRoom(db, { open: true });
    const ann = await joinAs(db, code, "Ann");
    const bob = await joinAs(db, code, "Bob");
    await add(ann.user, roomId, vids[3]);
    await expectError(add(ann.user, roomId, vids[3]), "already_queued");
    // Someone else may queue it.
    expect((await add(bob.user, roomId, vids[3])).status).toBe("queued");
    // Once Ann's has started, she may queue it again.
    await db.rpc(tv, "advance_queue", {
      p_room_id: roomId,
      p_expected_item_id: null,
      p_outcome: "done",
    });
    expect((await add(ann.user, roomId, vids[3])).status).toBe("queued");
  });

  it("refuses non-members, unknown rooms and ended rooms", async () => {
    const { roomId, tv, code } = await makeRoom(db);
    const ann = await joinAs(db, code, "Ann");
    await expectError(add(newUser(), roomId, vids[0]), "not_joined");
    await expectError(add(ann.user, crypto.randomUUID(), vids[0]), "room_not_found");
    await db.rpc(tv, "end_room", { p_room_id: roomId });
    await expectError(add(ann.user, roomId, vids[0]), "room_ended");
  });
});

describe("queue limits", () => {
  it("a guest may have 10 songs waiting (queue_full after); host and tv are exempt", async () => {
    const { code, roomId, tv, hostKey } = await makeRoom(db);
    const ann = await joinAs(db, code, "Ann");
    for (let i = 0; i < 10; i++) await add(ann.user, roomId, vids[i]);
    await expectError(add(ann.user, roomId, vids[10]), "queue_full");
    // Removing one frees a slot (removed songs do not count).
    const [first] = await order(roomId);
    await db.rpc(ann.user, "remove_queue_item", { p_item_id: first.id });
    expect((await add(ann.user, roomId, vids[10])).status).toBe("queued");
    // Host and tv are not limited per person.
    const host = await hostOf(code, hostKey);
    for (let i = 0; i < 12; i++) await add(host, roomId, vids[20 + i]);
    for (let i = 0; i < 12; i++) await add(tv, roomId, vids[20 + i]);
  });

  it("a room may have 200 songs waiting", async () => {
    const many = Array.from({ length: 201 }, () => videoId("m"));
    await insertVideos(
      db,
      many.map((v, i) => ({ video_id: v, raw_title: `Many ${i}`, song: `Many ${i}` })),
    );
    const { roomId, tv } = await makeRoom(db);
    await db.as(tv, async (tx) => {
      for (let i = 0; i < 200; i++) {
        await tx.query("select public.add_to_queue($1, $2)", [roomId, many[i]]);
      }
    });
    await expectError(add(tv, roomId, many[200]), "queue_full");
  }, 60_000);

  it("room_snapshot keeps only the latest 100 finished songs", async () => {
    const { code, roomId, tv } = await makeRoom(db, { open: true });
    const ann = await joinAs(db, code, "Ann");
    await db.sql(
      `insert into public.queue_items (room_id, video_id, participant_id, singer_name, position, status, ended_at)
       select $1, $2, $3, 'Ann', g, 'done', now() - make_interval(mins => 200 - g)
       from generate_series(1, 130) g`,
      [roomId, vids[0], ann.participantId],
    );
    const snap = (await db.rpcValue<{ history: { position: number }[] }>(tv, "room_snapshot", {
      p_room_id: roomId,
    }))!;
    expect(snap.history).toHaveLength(100);
    // Most recent first: positions 130 down to 31.
    expect(snap.history[0].position).toBe(130);
    expect(snap.history[99].position).toBe(31);
  });
});

describe("remove_queue_item", () => {
  it("lets a guest remove their own waiting song (a soft delete, invisible in the snapshot)", async () => {
    const { code, roomId } = await makeRoom(db);
    const ann = await joinAs(db, code, "Ann");
    const item = await add(ann.user, roomId, vids[0]);
    await db.rpc(ann.user, "remove_queue_item", { p_item_id: item.id });
    expect(await order(roomId)).toEqual([]);
    // Still a row (an UPDATE reaches Realtime subscribers; a DELETE would not
    // be filterable by room), with status 'removed'.
    const [row] = await db.sql<{ status: string }>(
      "select status from public.queue_items where id = $1",
      [item.id],
    );
    expect(row.status).toBe("removed");
    const snap = (await db.rpcValue<{ queue: unknown[]; history: unknown[] }>(
      ann.user,
      "room_snapshot",
      {
        p_room_id: roomId,
      },
    ))!;
    expect(snap.queue).toEqual([]);
    expect(snap.history).toEqual([]);
    // And the same song can be queued again.
    expect((await add(ann.user, roomId, vids[0])).status).toBe("queued");
  });

  it("no RPC hard-deletes rows that screens watch", async () => {
    const fns = await db.sql<{ name: string; src: string }>(
      `select n.nspname || '.' || p.proname as name, p.prosrc as src
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('public', 'private')`,
    );
    const deleters = fns.filter((f) =>
      /delete\s+from\s+public\.(rooms|participants|queue_items)\b/i.test(f.src),
    );
    expect(deleters.map((f) => f.name)).toEqual([]);
  });

  it("refuses a guest removing someone else's song; host and tv may", async () => {
    const { code, roomId, tv, hostKey } = await makeRoom(db);
    const ann = await joinAs(db, code, "Ann");
    const bob = await joinAs(db, code, "Bob");
    const host = await hostOf(code, hostKey);
    const a = await add(ann.user, roomId, vids[0]);
    const b = await add(ann.user, roomId, vids[1]);
    await expectError(db.rpc(bob.user, "remove_queue_item", { p_item_id: a.id }), "not_allowed");
    await db.rpc(host, "remove_queue_item", { p_item_id: a.id });
    await db.rpc(tv, "remove_queue_item", { p_item_id: b.id });
    expect(await order(roomId)).toEqual([]);
  });

  it("refuses removing the playing song (skip it instead)", async () => {
    const { code, roomId, tv } = await makeRoom(db, { open: true });
    const ann = await joinAs(db, code, "Ann");
    const a = await add(ann.user, roomId, vids[0]);
    await db.rpc(tv, "advance_queue", {
      p_room_id: roomId,
      p_expected_item_id: null,
      p_outcome: "done",
    });
    await expectError(db.rpc(ann.user, "remove_queue_item", { p_item_id: a.id }), "not_allowed");
    await expectError(db.rpc(tv, "remove_queue_item", { p_item_id: a.id }), "not_allowed");
  });

  it("is a no-op for an unknown item, and refuses non-members of the item's room", async () => {
    const { code, roomId } = await makeRoom(db);
    const ann = await joinAs(db, code, "Ann");
    const a = await add(ann.user, roomId, vids[0]);
    await db.rpc(ann.user, "remove_queue_item", { p_item_id: crypto.randomUUID() });
    await expectError(db.rpc(newUser(), "remove_queue_item", { p_item_id: a.id }), "not_joined");
    // Removing twice: the second call sees it already removed and does nothing.
    await db.rpc(ann.user, "remove_queue_item", { p_item_id: a.id });
    await db.rpc(ann.user, "remove_queue_item", { p_item_id: a.id });
  });
});

describe("move_queue_item", () => {
  async function roomWith(n: number) {
    const r = await makeRoom(db);
    const ann = await joinAs(db, r.code, "Ann");
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push((await add(ann.user, r.roomId, vids[i])).id);
    return { ...r, ann, ids };
  }
  const move = (user: string, item: string, before: string | null) =>
    db.rpc(user, "move_queue_item", { p_item_id: item, p_before_item_id: before });

  it("moves before another item, to the front, and to the end", async () => {
    const { tv, roomId, ids } = await roomWith(4);
    const [a, b, c, d] = ids;
    await move(tv, d, b); // a d b c
    expect((await order(roomId)).map((r) => r.id)).toEqual([a, d, b, c]);
    await move(tv, c, a); // c a d b
    expect((await order(roomId)).map((r) => r.id)).toEqual([c, a, d, b]);
    await move(tv, c, null); // a d b c
    expect((await order(roomId)).map((r) => r.id)).toEqual([a, d, b, c]);
    await move(tv, a, a); // no-op
    expect((await order(roomId)).map((r) => r.id)).toEqual([a, d, b, c]);
  });

  it("is host/tv only", async () => {
    const { ann, ids, code, hostKey, roomId } = await roomWith(2);
    await expectError(move(ann.user, ids[1], ids[0]), "not_allowed");
    const host = await hostOf(code, hostKey);
    await move(host, ids[1], ids[0]);
    expect((await order(roomId)).map((r) => r.id)).toEqual([ids[1], ids[0]]);
  });

  it("refuses moving before an item that is not waiting in the same room", async () => {
    const one = await roomWith(2);
    const other = await roomWith(1);
    await expectError(move(one.tv, one.ids[1], other.ids[0]), "not_allowed");
    await expectError(move(one.tv, one.ids[1], crypto.randomUUID()), "not_allowed");
  });

  /** Moves in the database and in a JS model, then checks they agree. */
  async function modelled(n: number) {
    const r = await roomWith(n);
    let model = [...r.ids];
    const step = async (item: string, before: string | null) => {
      await move(r.tv, item, before);
      if (before === item) return;
      model = model.filter((x) => x !== item);
      if (before === null) model.push(item);
      else model.splice(model.indexOf(before), 0, item);
    };
    const check = async () => {
      const rows = await order(r.roomId);
      expect(rows.map((x) => x.id)).toEqual(model);
      // As JS numbers (what the client sorts by) positions stay strictly increasing...
      const nums = rows.map((x) => Number(x.position));
      for (let i = 1; i < nums.length; i++) expect(nums[i]).toBeGreaterThan(nums[i - 1]);
      // ...and never grow long digit strings.
      for (const x of rows) expect(x.position.length).toBeLessThan(30);
    };
    return { ...r, step, check, model: () => model };
  }

  it("stays correct after 120 moves into the same gap (forces renumbering)", async () => {
    const q = await modelled(5);
    // Always move the last item to just before the second: the gap between
    // the first two halves every time.
    for (let i = 0; i < 120; i++) {
      const m = q.model();
      await q.step(m[m.length - 1], m[1]);
      if (i % 20 === 19) await q.check();
    }
    await q.check();
  }, 60_000);

  it("stays correct after 250 pseudo-random moves", async () => {
    const q = await modelled(8);
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let i = 0; i < 250; i++) {
      const m = q.model();
      const r = rand(m.length + 1);
      await q.step(m[rand(m.length)], r === m.length ? null : m[r]);
    }
    await q.check();
  }, 60_000);

  it("only moves waiting items", async () => {
    const r = await makeRoom(db, { open: true });
    const ann = await joinAs(db, r.code, "Ann");
    const a = await add(ann.user, r.roomId, vids[0]);
    const b = await add(ann.user, r.roomId, vids[1]);
    await db.rpc(r.tv, "advance_queue", {
      p_room_id: r.roomId,
      p_expected_item_id: null,
      p_outcome: "done",
    });
    await expectError(move(r.tv, a.id, null), "not_allowed");
    await expectError(move(r.tv, b.id, a.id), "not_allowed");
    // Unknown item: no-op.
    await move(r.tv, crypto.randomUUID(), null);
  });
});
