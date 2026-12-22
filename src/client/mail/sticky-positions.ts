/**
 * Where sticky notes placed on the screen are (StickyNotes.tsx). Kept in this browser (screens differ between
 * devices), per person, by note id.
 */
export type Pos = { x: number; y: number };
export type Positions = Record<string, Pos>;

/** Width of a note on the screen; also used to keep it inside the window. */
export const FLOAT_W = 240;
/** How much of a note stays in the window at least, so it can always be dragged back. */
export const KEEP_VISIBLE = 48;

/** The key before positions were kept per person (one browser, one set of notes, whoever signed in). */
export const LEGACY_POS_KEY = "relaymail.stickyPositions";
export const positionsKey = (userId: string) => `bishnoi.stickyPositions.${userId}`;

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const store = (): Store | null => { try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; } };

/** Only well-formed entries ({x, y} finite numbers) from what was stored. */
export function parsePositions(raw: string | null): Positions {
  try {
    const v = JSON.parse(raw ?? "{}") as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v as Record<string, Partial<Pos> | null>)
      .filter(([, p]) => Number.isFinite(p?.x) && Number.isFinite(p?.y))
      .map(([id, p]) => [id, { x: p!.x!, y: p!.y! }]));
  } catch { return {}; }
}

/** Keeps a note inside a window of this size (a smaller window, or one resized since it was placed). */
export function clampPos(p: Pos, width: number, height: number): Pos {
  return {
    x: Math.round(Math.min(Math.max(p.x, KEEP_VISIBLE - FLOAT_W), width - KEEP_VISIBLE)),
    y: Math.round(Math.min(Math.max(p.y, 0), height - KEEP_VISIBLE)),
  };
}
export const clampAll = (p: Positions, width: number, height: number): Positions =>
  Object.fromEntries(Object.entries(p).map(([id, pos]) => [id, clampPos(pos, width, height)]));

/** Positions of notes that no longer exist (deleted here, in the Notes app or on another device) are dropped. */
export const prunePositions = (p: Positions, noteIds: Iterable<string>): Positions => {
  const ids = new Set(noteIds);
  return Object.fromEntries(Object.entries(p).filter(([id]) => ids.has(id)));
};

/**
 * This person's positions, clamped to the window. The first time, the positions kept under the old shared key
 * move to this person (the old key is removed, so a second person on this browser doesn't inherit them).
 */
export function readPositions(userId: string, width: number, height: number, s: Store | null = store()): Positions {
  if (!s) return {};
  try {
    const key = positionsKey(userId);
    let raw = s.getItem(key);
    if (raw === null) {
      const legacy = s.getItem(LEGACY_POS_KEY);
      if (legacy !== null) {
        raw = legacy;
        s.setItem(key, legacy);
        s.removeItem(LEGACY_POS_KEY);
      }
    }
    return clampAll(parsePositions(raw), width, height);
  } catch { return {}; }
}

export function writePositions(userId: string, p: Positions, s: Store | null = store()) {
  try { s?.setItem(positionsKey(userId), JSON.stringify(p)); } catch { /* storage full or off: positions last until reload */ }
}
