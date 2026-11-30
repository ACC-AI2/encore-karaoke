"use server";
/**
 * Admin → Rooms actions. Every export runs through adminAction (session first, then
 * input validation, then the service-role client).
 *
 * Removing one person or one waiting song isn't here: the RPCs that do it safely
 * (remove_participant, remove_queue_item) act as the room's host via auth.uid() and
 * can't be called with the service role.
 */
import { refresh } from "next/cache";
import { z } from "zod";
import { adminAction, parseInput } from "../action";
import { deleteRoom } from "../rooms";
import { endRoom } from "../status";

const RoomInput = z.object({ roomId: z.uuid() });

/** End the party for everyone, as the host's End does (admin_end_room). */
export async function endRoomForEveryone(input: unknown) {
  return adminAction("End the party", async (db) => {
    const { roomId } = parseInput(RoomInput, input);
    await endRoom(db, roomId);
    refresh();
    return { ended: true as const };
  });
}

/** Delete a room (ending it first if it's live) and everything hanging off it. */
export async function deleteRoomForGood(input: unknown) {
  return adminAction("Delete room", async (db) => {
    const { roomId } = parseInput(RoomInput, input);
    const done = await deleteRoom(db, roomId);
    refresh();
    return done;
  });
}
