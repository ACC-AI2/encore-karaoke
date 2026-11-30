"use server";
/** Status page actions. Every export runs through adminAction (session first). */
import { refresh } from "next/cache";
import { z } from "zod";
import { adminAction, parseInput } from "../action";
import { endRoom } from "../status";

export async function endLiveRoom(input: unknown) {
  return adminAction("End room", async (db) => {
    const { roomId } = parseInput(z.object({ roomId: z.uuid() }), input);
    await endRoom(db, roomId);
    refresh();
    return null;
  });
}
