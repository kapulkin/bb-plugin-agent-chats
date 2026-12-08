// A Claude desktop app chat runs on a chain of Claude Code session files.
// Each time the app resumes the chat it starts a new file holding a copy of
// the conversation since the last compaction, and lists the files it replaced
// in its record (`priorCliSessionIds`, oldest first). Files that start at the
// same compaction are copies of one stretch of the chat, each newer one
// longer. The SDK reads one file and stops at its first compaction, so a
// chat's view would start at a compaction summary.
//
// The whole history is the stretch of each group's newest file, oldest group
// first, then the current file's. Within a file the messages are found by
// walking back from its last one through `parentUuid` (and a compaction
// boundary's `logicalParentUuid`). The app writes a file's opening records
// with links that can loop back (observed with Claude app files of 2026-11),
// so a walk stops at a message it has already seen.
import { open, readFile, stat } from "node:fs/promises";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";

type RawRecord = Record<string, unknown>;

/** Most messages taken in all. */
const MAX_MESSAGES = 100_000;
/** Bytes read from a file's start to find which compaction it starts at. */
const HEAD_BYTES = 256 * 1024;

const parsed = new Map<string, { mtimeMs: number; size: number; records: RawRecord[] }>();
/** Parsed files kept between loads; session files are large, so few. */
const CACHE_FILES = 3;

/** A session file's records that carry a uuid, in file order; reparsed only when the file changed. */
async function recordsOf(file: string): Promise<RawRecord[] | null> {
  let info;
  try {
    info = await stat(file);
  } catch {
    return null;
  }
  const cached = parsed.get(file);
  if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    parsed.delete(file);
    parsed.set(file, cached);
    return cached.records;
  }
  const records: RawRecord[] = [];
  for (const line of (await readFile(file, "utf8")).split("\n")) {
    if (!line.includes('"uuid"')) continue;
    try {
      const record = JSON.parse(line) as RawRecord;
      if (typeof record.uuid === "string") records.push(record);
    } catch {
      // A line being written.
    }
  }
  parsed.set(file, { mtimeMs: info.mtimeMs, size: info.size, records });
  while (parsed.size > CACHE_FILES) parsed.delete(parsed.keys().next().value!);
  return records;
}

/**
 * Which stretch of the chat a file holds: the uuid of the compaction boundary
 * it starts at, or null when it starts with ordinary messages (the chat's
 * first file) or cannot be read.
 */
export async function startingCompaction(file: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    for (const line of buffer.subarray(0, bytesRead).toString("utf8").split("\n")) {
      if (!line.includes('"uuid"')) continue;
      try {
        const record = JSON.parse(line) as RawRecord;
        if (typeof record.uuid !== "string") continue;
        return record.subtype === "compact_boundary" ? record.uuid : null;
      } catch {
        return null;
      }
    }
    return null;
  } finally {
    await handle.close();
  }
}

/** The message a record follows: its parent, or across a compaction boundary, the message before it. */
function parentOf(record: RawRecord): string | null {
  if (typeof record.parentUuid === "string") return record.parentUuid;
  if (typeof record.logicalParentUuid === "string") return record.logicalParentUuid;
  return null;
}

const isMessage = (record: RawRecord) =>
  (record.type === "user" || record.type === "assistant") && record.isSidechain !== true && record.message !== undefined;

/** A file's conversation, oldest first: back from its last message while the links stay in the file. */
export function fileConversation(records: RawRecord[]): RawRecord[] {
  const byUuid = new Map(records.map((record) => [record.uuid as string, record]));
  const last = [...records].reverse().find(isMessage);
  const taken: RawRecord[] = [];
  const visited = new Set<string>();
  let record = last;
  while (record !== undefined && taken.length < MAX_MESSAGES) {
    const uuid = record.uuid as string;
    if (visited.has(uuid)) break;
    visited.add(uuid);
    if (isMessage(record)) taken.push(record);
    const next = parentOf(record);
    record = next === null ? undefined : byUuid.get(next);
  }
  return taken.reverse();
}

/** A raw record in the shape the SDK returns messages in. */
function asSessionMessage(record: RawRecord): SessionMessage {
  return {
    type: record.type as "user" | "assistant",
    uuid: record.uuid as string,
    session_id: String(record.sessionId ?? ""),
    message: record.message,
    parent_tool_use_id: null,
    parent_agent_id: null,
    ...(record.timestamp === undefined ? {} : { timestamp: record.timestamp }),
    ...(record.isMeta === true ? { is_meta: true } : {}),
    ...(record.isCompactSummary === true ? { isCompactSummary: true } : {}),
    // Who wrote a user record, as the SDK passes it on; `turnOrigin` marks text the Claude app wrote.
    ...(record.origin !== null && typeof record.origin === "object" ? { origin: record.origin } : {}),
    ...(typeof record.turnOrigin === "string" ? { turnOrigin: record.turnOrigin } : {}),
  } as unknown as SessionMessage;
}

/**
 * The chat's messages before those the SDK returned (`shown`), oldest first:
 * the stretch of the newest file of each group of `priorFiles` (oldest first,
 * grouped by the compaction they start at), then the current file's, without
 * repeats and without `shown`.
 */
export async function earlierMessages(currentFile: string, priorFiles: string[], shown: Set<string>): Promise<SessionMessage[]> {
  const currentStart = await startingCompaction(currentFile);
  // The newest file of each stretch; a stretch the current file continues is the current file's.
  const newestOf = new Map<string, string>();
  for (const file of priorFiles) {
    const start = await startingCompaction(file);
    const key = start ?? `plain:${file}`;
    if (start !== null && start === currentStart) continue;
    newestOf.delete(key);
    newestOf.set(key, file);
  }
  const taken: RawRecord[] = [];
  const seen = new Set<string>(shown);
  for (const file of [...newestOf.values(), currentFile]) {
    const records = await recordsOf(file);
    if (records === null) continue;
    for (const record of fileConversation(records)) {
      const uuid = record.uuid as string;
      if (seen.has(uuid)) continue;
      seen.add(uuid);
      taken.push(record);
      if (taken.length >= MAX_MESSAGES) break;
    }
  }
  return taken.map(asSessionMessage);
}
