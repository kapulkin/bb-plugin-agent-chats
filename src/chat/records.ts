// The newest record of a JSONL session file that matches, read from the end
// of the file: Claude Code records a reply's effort and a message's permission
// mode, Codex a turn's approval policy and sandbox, on records the clients'
// own interfaces do not return.
import { open } from "node:fs/promises";

/** How much of a file's end is read first; then all of it, up to the cap, when that has no match. */
const TAIL_BYTES = 512 * 1024;
const WHOLE_FILE_MAX_BYTES = 64 * 1024 * 1024;

/**
 * The value `pick` returns for the newest line of `file` it accepts (not
 * undefined); undefined when no line matches, or the file cannot be read.
 * The file's last 512 KB are read first; a long last turn can push the record
 * further back (a Codex turn's context comes at its start), so then the whole
 * file is read, up to 64 MB. Lines without `needle` are not parsed.
 */
export async function newestRecord<T>(file: string, needle: string, pick: (record: Record<string, unknown>) => T | undefined): Promise<T | undefined> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch {
    return undefined;
  }
  try {
    const { size } = await handle.stat();
    for (const span of [TAIL_BYTES, WHOLE_FILE_MAX_BYTES]) {
      const length = Math.min(size, span);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      const lines = buffer.toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i]!;
        if (!line.includes(needle)) continue;
        try {
          const picked = pick(JSON.parse(line) as Record<string, unknown>);
          if (picked !== undefined) return picked;
        } catch {
          // The cut first line, or one being written.
        }
      }
      // The whole file was read already.
      if (length === size) break;
    }
    return undefined;
  } finally {
    await handle.close();
  }
}
