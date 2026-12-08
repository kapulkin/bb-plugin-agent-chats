// Which chats have an agent at work right now.
//
// Claude Code keeps one record per live session in
// `<CLAUDE_CONFIG_DIR or ~/.claude>/sessions/<pid>.json` (CLI, desktop app, and
// Agent SDK sessions alike) with its `status`: `busy` while a turn runs,
// `waiting` while it is blocked on the user (a permission dialog), `idle`
// otherwise. A record whose process is gone is stale and ignored.
//
// Codex keeps no such record. A Codex chat counts as running while the last
// turn in its rollout is open (`task_started` without a later `task_complete`
// or `turn_aborted`) and its newest event is recent: a turn left open by a
// crashed or killed Codex stops counting once it has been quiet that long. The
// event timestamps are used, not the file's modified time, which Windows may
// not update while Codex keeps the file open.
import { open, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { UUID, type ChatActivity } from "../shared/contract";

/** A Codex turn with no event for this long no longer counts as running. */
export const CODEX_QUIET_MS = 10 * 60_000;
/** How much of a rollout's end is read to find its last turn. */
const ROLLOUT_TAIL_BYTES = 256 * 1024;

export function claudeSessionsDir(): string {
  const configured = process.env.CLAUDE_CONFIG_DIR?.trim();
  return path.join(configured ? configured : path.join(homedir(), ".claude"), "sessions");
}

/** The stronger of two activities: a chat waiting on the user outranks a running one. */
export function strongerActivity(a: ChatActivity | undefined, b: ChatActivity | undefined): ChatActivity | undefined {
  return a === "waiting" || b === "waiting" ? "waiting" : (a ?? b);
}

/** Whether a process with this id exists; a process of another user counts. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Activity of one Claude Code live-session record; undefined when idle, unknown, or stale. */
export function claudeRecordActivity(
  record: unknown,
  alive: (pid: number) => boolean = processAlive,
): { sessionId: string; activity: ChatActivity } | undefined {
  if (typeof record !== "object" || record === null) return undefined;
  const { sessionId, status, pid } = record as { sessionId?: unknown; status?: unknown; pid?: unknown };
  if (typeof sessionId !== "string" || !UUID.test(sessionId)) return undefined;
  const activity = status === "busy" ? "running" : status === "waiting" ? "waiting" : undefined;
  if (activity === undefined) return undefined;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || !alive(pid)) return undefined;
  return { sessionId: sessionId.toLowerCase(), activity };
}

/** Claude Code sessions at work, by lowercase session id. */
export async function readClaudeActivity(): Promise<Map<string, ChatActivity>> {
  const dir = claudeSessionsDir();
  const active = new Map<string, ChatActivity>();
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return active;
  }
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    let record: unknown;
    try {
      record = JSON.parse(await readFile(path.join(dir, name), "utf8"));
    } catch {
      // Being written, or left empty by a crashed session.
      continue;
    }
    const found = claudeRecordActivity(record);
    if (found !== undefined) active.set(found.sessionId, strongerActivity(active.get(found.sessionId), found.activity)!);
  }
  return active;
}

/**
 * The last turn of a rollout's end: whether it is still open and when the
 * newest event happened. `truncated` says the text starts mid-file; a tail
 * with events but no turn boundary is then inside a turn longer than the tail.
 */
export function codexLastTurn(tail: string, truncated: boolean): { open: boolean; lastEventAt: number | null } {
  const lines = tail.split("\n");
  // The first line of a cut tail is partial.
  if (truncated) lines.shift();
  let boundary: "started" | "ended" | null = null;
  let lastEventAt: number | null = null;
  let events = 0;
  for (const line of lines) {
    if (line.trim() === "") continue;
    let record: { timestamp?: unknown; type?: unknown; payload?: { type?: unknown } };
    try {
      record = JSON.parse(line) as typeof record;
    } catch {
      // A line Codex is still writing.
      continue;
    }
    events += 1;
    const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
    if (Number.isFinite(at)) lastEventAt = Math.max(lastEventAt ?? at, at);
    if (record.type !== "event_msg") continue;
    const kind = record.payload?.type;
    if (kind === "task_started") boundary = "started";
    else if (kind === "task_complete" || kind === "turn_aborted") boundary = "ended";
  }
  const open = boundary === "started" || (boundary === null && truncated && events > 0);
  return { open, lastEventAt };
}

async function readTail(file: string): Promise<{ text: string; truncated: boolean } | null> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch {
    return null;
  }
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, ROLLOUT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return { text: buffer.toString("utf8"), truncated: size > length };
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/** Whether the Codex rollout `file` has a turn at work at `now`. */
export async function codexRolloutRunning(file: string, now: number): Promise<boolean> {
  // Compressed rollouts are old ones Codex has finished with.
  if (file.endsWith(".zst")) return false;
  const tail = await readTail(file);
  if (tail === null) return false;
  const turn = codexLastTurn(tail.text, tail.truncated);
  return turn.open && turn.lastEventAt !== null && now - turn.lastEventAt < CODEX_QUIET_MS;
}
