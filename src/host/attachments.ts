// Files sent with a chat message. The view sends them as base64; the host
// saves each one under the plugin's data folder, because the agents read
// files from disk: Codex takes images by path, and both agents read other
// files from the path the message names. Claude Code also gets images inline.
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Attachment } from "../shared/contract";
import type { SendOptions } from "../chat/hub";

/** Image types both agents accept as images; other files are sent by path. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** A file name safe on every host, keeping its extension. */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).at(-1) ?? "";
  const cleaned = base.replace(/[<>:"|?*\u0000-\u001f]/g, "_").replace(/^\.+/, "").trim();
  return cleaned === "" ? "file" : cleaned.slice(0, 120);
}

/**
 * Save `attachments` in a new folder under `<dataDir>/attachments` and return
 * the send options for them. Saved files stay: the agent may read them later
 * in the chat.
 */
export async function saveAttachments(
  dataDir: string,
  attachments: Attachment[] | undefined,
  choice: { model?: string | undefined; effort?: string | undefined },
): Promise<SendOptions> {
  const options: SendOptions = {
    ...(choice.model === undefined ? {} : { model: choice.model }),
    ...(choice.effort === undefined ? {} : { effort: choice.effort }),
    images: [],
    files: [],
  };
  if (attachments === undefined || attachments.length === 0) return options;
  const folder = path.join(dataDir, "attachments", randomUUID());
  await mkdir(folder, { recursive: true });
  const used = new Set<string>();
  for (const attachment of attachments) {
    let name = safeFileName(attachment.name);
    // Two files of the same name in one message keep apart.
    for (let n = 2; used.has(name.toLowerCase()); n += 1) name = `${n}-${safeFileName(attachment.name)}`;
    used.add(name.toLowerCase());
    const file = path.join(folder, name);
    await writeFile(file, Buffer.from(attachment.data, "base64"));
    if (IMAGE_TYPES.has(attachment.mime)) options.images.push({ name, path: file, mime: attachment.mime, data: attachment.data });
    else options.files.push(file);
  }
  return options;
}
