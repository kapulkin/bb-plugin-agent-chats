// Host entry: runs on bb's primary host, which holds the Claude Code and Codex
// stores. It lists chats from the store metadata (host/chat-index.ts), drives the
// chats open in chat views, whose full conversations it reads and writes
// through the Claude Agent SDK and `codex app-server` (chat/claude.ts,
// chat/codex.ts), and opens a chat in its desktop app (host/launch.ts).
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { ClaudeChat, claudeModels, claudeQuota, startNewClaudeChat } from "./chat/claude";
import { CodexChat, codexModels, codexQuota, startNewCodexChat, stopCodexAppServer } from "./chat/codex";
import { homedir } from "node:os";
import { saveAttachments } from "./host/attachments";
import { ChatSession, setChatEmitter } from "./chat/hub";
import { hostContract, hostSignals, type ChatClient } from "./shared/contract";
import { chatKey, type HostContext } from "./host/scanned-chat";
import { displayTitle, findChat, knownProjectFolder, onChatFileChanged, onDesktopRecordsChanged, scan, watchStores } from "./host/chat-index";
import { readDesktopChats } from "./host/claude-desktop";
import { openInApp, openNewChatInApp, requireFolder } from "./host/launch";

type ChatDriver = ClaudeChat | CodexChat;

/**
 * Chat drivers by `client:id`, with the number of views attached to each. The
 * entry holds the driver's creation, so concurrent calls share one driver. A
 * driver is closed when its last view detaches and dropped once it is idle.
 */
const chats = new Map<string, { chat: Promise<ChatDriver>; views: number }>();

/** Track `chat` under `key`; the entry is dropped when the driver releases with no view attached. */
function register(key: string, chat: Promise<ChatDriver>): { chat: Promise<ChatDriver>; views: number } {
  const entry = { chat, views: 0 };
  chats.set(key, entry);
  chat.then(
    (driver) => {
      driver.onReleased = () => {
        if (chats.get(key) !== entry || entry.views > 0) return;
        chats.delete(key);
        if (driver instanceof CodexChat) driver.dispose();
      };
    },
    () => {
      if (chats.get(key) === entry) chats.delete(key);
    },
  );
  return entry;
}

function chatFor(client: ChatClient, id: string, context: HostContext): Promise<ChatDriver> {
  setChatEmitter((event) => context.experimental_emitSignal("chatEvent", event));
  const key = chatKey(client, id);
  const existing = chats.get(key);
  if (existing !== undefined) return existing.chat;
  const create = async (): Promise<ChatDriver> => {
    const session = new ChatSession(client, id);
    if (client !== "claude") return new CodexChat(session, id);
    const found = await findChat(client, id, context.experimental_paths.dataDir);
    return new ClaudeChat(session, id, found.cwd, false, found.priorSessions ?? []);
  };
  // Registered before any await, so a concurrent call finds this entry.
  return register(key, create()).chat;
}

// A chat that works in another client (the Claude app, a terminal, the Codex app) writes to
// its files, not through a driver here: open views reload when those files change. A turn
// this host's own driver runs streams its entries already, so that one is left alone.
onChatFileChanged((client, id) => {
  const entry = chats.get(chatKey(client, id));
  if (entry === undefined || entry.views === 0) return;
  entry.chat.then(
    (chat) => {
      if (chat.session.status !== "running") chat.session.reset();
    },
    () => undefined,
  );
});
// The Claude app continued an open chat in a new session file: its views switch to it.
onDesktopRecordsChanged(() => {
  const open = [...chats.entries()].filter(([key, entry]) => key.startsWith("claude:") && entry.views > 0);
  if (open.length === 0) return;
  void readDesktopChats([]).then((records) => {
    for (const [key, entry] of open) {
      const record = records.find((candidate) => chatKey("claude", candidate.current) !== key && candidate.priors.some((prior) => chatKey("claude", prior) === key));
      if (record !== undefined) void entry.chat.then((chat) => chat.session.moved(record.current), () => undefined);
    }
  }, () => undefined);
});

/** Views attached to a chat's driver; null when the host holds no driver for it. */
export function attachedViews(client: ChatClient, id: string): number | null {
  return chats.get(chatKey(client, id))?.views ?? null;
}

/**
 * The folder a new chat starts in: `cwd` when it is a project folder of the
 * listing (the host never runs a chat in a folder the app merely names). A
 * chat without a project is started by the client's desktop app, which makes
 * its folder; bb makes none.
 */
async function newChatFolder(cwd: string): Promise<string> {
  const folder = knownProjectFolder(cwd);
  if (folder === null) throw new Error(`No listed project has the folder ${cwd}`);
  await requireFolder(folder);
  return folder;
}

/** The Codex turn of a chat item, which Codex edits and forks address. */
async function codexTurnOf(chat: CodexChat, itemId: string): Promise<string> {
  const item = (await chat.history()).find((candidate) => candidate.id === itemId);
  if (item?.turnId == null) throw new Error("The message is no longer in this chat");
  return item.turnId;
}

export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: hostSignals,
  handlers: {
    watch: async (_input, context) => ({ watching: await watchStores(context) }),
    scan: ({ includeBbChats, force }, context) => scan(includeBbChats, force, context.experimental_paths.dataDir),
    open: async ({ client, id }, context) => {
      const chat = await findChat(client, id, context.experimental_paths.dataDir);
      return { message: await openInApp(chat) };
    },
    locate: async ({ client, id }, context) => {
      const chat = await findChat(client, id, context.experimental_paths.dataDir);
      await requireFolder(chat.cwd);
      return { cwd: chat.cwd, title: displayTitle(chat) };
    },
    new_chat_folder: async ({ cwd }) => ({ cwd: await newChatFolder(cwd) }),
    // Without a project the app makes the folder and briefs the model itself.
    new_in_app: async ({ client, cwd }) => ({
      message: await openNewChatInApp(client, cwd === null ? null : await newChatFolder(cwd)),
    }),
    chat_new: async ({ client, cwd, text, model, effort, attachments }, context) => {
      setChatEmitter((event) => context.experimental_emitSignal("chatEvent", event));
      const folder = await newChatFolder(cwd);
      const options = await saveAttachments(context.experimental_paths.dataDir, attachments, { model, effort });
      const created =
        client === "claude" ? await startNewClaudeChat(folder, text, { options }) : await startNewCodexChat(folder, text, { options });
      // The new chat's view attaches to the driver that already runs its first turn.
      register(chatKey(client, created.id), Promise.resolve(created.chat));
      return { client, id: created.id };
    },
    chat_load: async ({ client, id, attach }, context) => {
      const pending = chatFor(client, id, context);
      // Counted before any await, so a close that follows always finds it.
      if (attach === true) chats.get(chatKey(client, id))!.views += 1;
      const chat = await pending;
      const { session } = chat;
      // Read the sequence number first: events after it apply on top of this history.
      const seq = session.seq;
      const cwd = await findChat(client, id, context.experimental_paths.dataDir).then(
        (found) => found.cwd,
        () => null,
      );
      const items = session.withLive(await chat.history());
      const earlier = chat instanceof ClaudeChat ? chat.earlierSummary() : undefined;
      return { items, status: session.status, error: session.error, requests: session.requests(), seq, cwd, ...(earlier === undefined ? {} : { earlier }) };
    },
    chat_earlier: async ({ client, id, end, limit }, context) => {
      const chat = await chatFor(client, id, context);
      return chat instanceof ClaudeChat ? chat.earlierPage(end, limit) : { start: 0, items: [] };
    },
    chat_send: async ({ client, id, text, model, effort, attachments }, context) => {
      const chat = await chatFor(client, id, context);
      await chat.send(text, await saveAttachments(context.experimental_paths.dataDir, attachments, { model, effort }));
      return {};
    },
    chat_permissions: async ({ client, id }, context) => (await chatFor(client, id, context)).permissions(),
    chat_set_permissions: async ({ client, id, mode }, context) => {
      const chat = await chatFor(client, id, context);
      return chat instanceof ClaudeChat ? chat.setPermissionMode(mode) : chat.setPermissions(mode);
    },
    chat_quota: async ({ client }) => (client === "claude" ? claudeQuota() : codexQuota()),
    chat_models: async ({ client, id }, context) => {
      if (id !== undefined) return (await chatFor(client, id, context)).models();
      // A new chat: the client's models, with its defaults.
      const models = client === "claude" ? await claudeModels(homedir()) : await codexModels();
      return { models: models.map((model) => ({ id: model.id, label: model.label, efforts: model.efforts, defaultEffort: model.defaultEffort })), model: null, effort: null };
    },
    chat_stop: async ({ client, id }, context) => {
      await (await chatFor(client, id, context)).stop();
      return {};
    },
    chat_close: async ({ client, id }) => {
      const entry = chats.get(chatKey(client, id));
      if (entry === undefined || entry.views === 0) return {};
      entry.views -= 1;
      if (entry.views > 0) return {};
      const chat = await entry.chat.catch(() => null);
      // A view may have attached again meanwhile.
      if (entry.views === 0) chat?.close();
      return {};
    },
    chat_edit_preview: async ({ client, id, messageId }, context) => {
      const chat = await chatFor(client, id, context);
      return chat instanceof ClaudeChat ? chat.previewEdit(messageId) : chat.previewEdit();
    },
    chat_edit: async ({ client, id, messageId, text }, context) => {
      const chat = await chatFor(client, id, context);
      if (chat instanceof CodexChat) {
        await chat.edit(await codexTurnOf(chat, messageId), text, messageId);
        return { client, id };
      }
      const result = await chat.edit(messageId, text);
      // The new chat's view attaches to the driver that already runs its first turn.
      if (result.newChat !== null) register(chatKey("claude", result.id), Promise.resolve(result.newChat));
      return { client, id: result.id };
    },
    chat_fork: async ({ client, id, messageId }, context) => {
      const chat = await chatFor(client, id, context);
      const forked = chat instanceof ClaudeChat ? await chat.fork(messageId) : await chat.fork(await codexTurnOf(chat, messageId));
      return { client, id: forked };
    },
    chat_answer: async ({ client, id, requestId, optionId, answers }, context) => {
      if ((optionId === undefined) === (answers === undefined)) throw new Error("Answer with an option or with answers to the questions");
      const { session } = await chatFor(client, id, context);
      // Throws for an option the request does not offer, or answers its questions do not take.
      if (answers !== undefined) session.answerQuestions(requestId, answers);
      else session.answer(requestId, optionId!);
      return {};
    },
  },
  dispose: async () => {
    // Running turns end with the worker: interrupt Claude queries and Codex turns first.
    await Promise.allSettled([...chats.values()].map(async (entry) => (await entry.chat).shutdown()));
    chats.clear();
    stopCodexAppServer();
  },
});
