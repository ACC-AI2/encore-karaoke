/** An in-memory RoomSource for tests: set `rooms` and `snaps`, flip `failing`. */
import type { RoomCandidate, RoomsMode } from "../room-pick";
import type { RoomSource } from "../room-source";
import type { LightingSnapshot } from "../types";

export class FakeRoomSource implements RoomSource {
  rooms: RoomCandidate[] = [];
  snaps = new Map<string, LightingSnapshot>();
  /** The household has a trusted screen (the TV), as it will at a real party. */
  anyTrustedScreen = true;
  failing = false;
  watched: (string | null)[] = [];
  /** The latest watch's callback: call it to play a Realtime event. */
  emit: () => void = () => {};
  reads = 0;
  snapshotReads = 0;

  async candidates(_now: number, mode: RoomsMode) {
    this.reads++;
    if (this.failing) throw new Error("fetch failed");
    // Like the real source: in trusted mode, only rooms on a trusted screen come back.
    const rooms = mode === "trusted" ? this.rooms.filter((r) => r.tvTrusted) : this.rooms;
    return { rooms: structuredClone(rooms), anyTrustedScreen: this.anyTrustedScreen };
  }

  async snapshot(roomId: string) {
    this.snapshotReads++;
    if (this.failing) throw new Error("fetch failed");
    const s = this.snaps.get(roomId);
    return s ? structuredClone(s) : null;
  }

  watch(roomId: string | null, onChange: () => void) {
    this.watched.push(roomId);
    this.emit = onChange;
    return () => {};
  }

  /** Set one room's candidate row and snapshot together (on a trusted TV unless told). */
  set(snap: LightingSnapshot, over: Partial<RoomCandidate> = {}, now = Date.now()): void {
    const c: RoomCandidate = {
      id: snap.room.id,
      code: snap.room.code,
      themeId: snap.room.themeId,
      status: snap.room.status,
      createdAt: now - 3600_000,
      openedAt: snap.room.status === "open" ? now - 1800_000 : null,
      lastActivityAt: now,
      tvTrusted: true,
      ...over,
    };
    this.rooms = [...this.rooms.filter((r) => r.id !== c.id), c].filter(
      (r) => r.status !== "ended",
    );
    this.snaps.set(snap.room.id, snap);
  }
}
