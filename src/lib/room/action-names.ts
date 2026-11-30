import type { RoomActions } from "./types";

/**
 * Every RoomActions method, for the wrappers that forward actions by name
 * (lazy-client, useRoom, the unconfigured client). A name missing here would be
 * `undefined` at runtime behind a type that says it exists, so this fails to
 * compile until it lists them all.
 */
export const ROOM_ACTION_NAMES = [
  "addToQueue",
  "removeFromQueue",
  "react",
  "reportSong",
  "rateSong",
  "moveInQueue",
  "setPlayback",
  "restartSong",
  "skipSong",
  "setLocked",
  "setTheme",
  "openRoom",
  "endRoom",
  "removeParticipant",
  "rotateHostKey",
  "demoteHost",
  "getHostKey",
  "advanceQueue",
  "getMedia",
] as const satisfies readonly (keyof RoomActions)[];

type Missing = Exclude<keyof RoomActions, (typeof ROOM_ACTION_NAMES)[number]>;
const exhaustive: [Missing] extends [never] ? true : Missing = true;
void exhaustive;
