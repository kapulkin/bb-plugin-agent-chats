import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { answerQuestions, ClaudeChat, claudeExecutable, drainQuery, editPlan, forkPoint, lastClaudeEffort, lastClaudePermissionMode, mapClaudeMessages } from "./claude";
import { AppServer, CodexChat, codexPermissionPreset, mapCodexTurns, startNewCodexChat } from "./codex";
import { isSystemReminder } from "../shared/text";
import { ChatSession, pendingUserItem, setChatEmitter } from "./hub";
import type { ChatEvent, ChatItem } from "../shared/contract";

const msg = (type: "user" | "assistant", uuid: string, content: unknown): SessionMessage => ({
  type,
  uuid,
  session_id: "s",
  message: { role: type, content },
  parent_tool_use_id: null,
  parent_agent_id: null,
});

// Two turns: a prompt, a Write with its result, a reply; then a second prompt and reply.
const session: SessionMessage[] = [
  msg("user", "u1", "Write ALPHA"),
  msg("assistant", "a1", [{ type: "tool_use", id: "t1", name: "Write", input: { file_path: "a.txt", content: "ALPHA" } }]),
  msg("user", "r1", [{ type: "tool_result", tool_use_id: "t1", content: "written" }]),
  msg("assistant", "a2", [{ type: "text", text: "DONE" }]),
  msg("user", "u2", [{ type: "text", text: "Write BETA" }]),
  msg("assistant", "a3", [{ type: "text", text: "DONE again" }]),
];

describe("Claude Code history", () => {
  it("maps prompts, tool calls with results and patches, and replies", () => {
    const items = mapClaudeMessages(session);
    expect(items.map((i) => [i.kind, i.id, i.editable])).toEqual([
      ["user", "u1", true],
      ["tool", "t1", false],
      ["assistant", "a2#0", false],
      ["user", "u2", true],
      ["assistant", "a3#0", false],
    ]);
    const tool = items[1]!;
    expect(tool.tool).toMatchObject({ name: "Write", output: "written", status: "completed" });
    expect(tool.patches?.[0]?.diff).toContain("+ALPHA");
  });

  it("plans in-place edits: resume point, drop guard only for the last prompt, first prompt flagged", () => {
    expect(editPlan(session, "u2")).toEqual({ kept: "a2", dropsTurn: "u2", first: false });
    expect(editPlan(session, "u1")).toEqual({ kept: null, dropsTurn: null, first: true });
    const three = [...session, msg("user", "u3", "Write DELTA"), msg("assistant", "a4", [{ type: "text", text: "ok" }])];
    expect(editPlan(three, "u2")).toEqual({ kept: "a2", dropsTurn: null, first: false });
    expect(() => editPlan(session, "r1")).toThrow(/no longer in this chat/);
  });

  it("shows a prompt without the system reminder sent before it", () => {
    // The Claude app sends one before the first message of a chat without a project.
    const reminder = "<system-reminder>\nThe working directory is a scratch folder.\n</system-reminder>";
    const items = mapClaudeMessages([msg("user", "u1", [{ type: "text", text: reminder }, { type: "text", text: "Draw a pelican" }])]);
    expect(items.map((item) => item.text)).toEqual(["Draw a pelican"]);
    // A message that is only a reminder still shows something.
    expect(mapClaudeMessages([msg("user", "u2", [{ type: "text", text: reminder }])])[0]?.text).toBe(reminder);
  });

  it("shows text other agents and Claude Code put in the user's place as agent items, never editable", () => {
    // As Claude Code writes them (2.1.325); the SDK passes `is_meta` and `isCompactSummary` through.
    const report = [
      "Another Claude session sent a message:",
      '<agent-message from="a8303f2b528b3549d">',
      "[Subagent hand-back] The text below is the final report of a subagent this session delegated to. The report follows:",
      "  ## Findings",
      "  ",
      "  - one",
      "</agent-message>",
      "",
      "That other Claude session is an agent working inside this same session.",
    ].join("\n");
    const notification = [
      "<task-notification>",
      "<task-id>a8303f2b528b3549d</task-id>",
      "<status>completed</status>",
      '<summary>Agent "Map web flows" finished</summary>',
      "</task-notification>",
    ].join("\n");
    const records: SessionMessage[] = [
      { ...msg("user", "c1", "This session is being continued from a previous conversation."), isCompactSummary: true } as SessionMessage,
      msg("user", "u1", "Map the flows"),
      msg("assistant", "a1", [{ type: "text", text: "Delegating." }]),
      { ...msg("user", "p1", [{ type: "text", text: report }]), is_meta: true } as SessionMessage,
      { ...msg("user", "p2", '<agent-message from="x">\nCan you check?\n</agent-message>'), is_meta: true } as SessionMessage,
      { ...msg("user", "m1", "Base directory for this skill: C:\\skills\\x"), is_meta: true } as SessionMessage,
      msg("user", "n1", notification),
      msg("assistant", "a2", [{ type: "text", text: "Here is the map." }]),
    ];
    const items = mapClaudeMessages(records);
    expect(items.map((item) => [item.kind, item.id, item.editable, item.label ?? null])).toEqual([
      ["agent", "c1", false, "Summary of the earlier conversation"],
      ["user", "u1", true, null],
      ["assistant", "a1#0", false, null],
      ["agent", "p1", false, "Subagent report"],
      ["agent", "p2", false, "Message from another agent"],
      ["agent", "m1", false, "Added by Claude Code"],
      ["notice", "n1", false, null],
      ["assistant", "a2#0", false, null],
    ]);
    // The report without the harness frame and its indent; the notice is the task's summary.
    expect(items[3]!.text).toBe("## Findings\n\n- one");
    expect(items[4]!.text).toBe("Can you check?");
    expect(items[6]!.text).toBe('Agent "Map web flows" finished');
    // Only the user's own message can be edited; turns still end where the CLI ends them.
    expect(() => editPlan(records, "p1")).toThrow(/no longer in this chat/);
    expect(() => editPlan(records, "n1")).toThrow(/no longer in this chat/);
    expect(editPlan(records, "u1")).toEqual({ kept: "c1", dropsTurn: null, first: false });
    expect(forkPoint(records, "u1")).toBe("a1");
  });

  it("forks through the end of the pressed message's turn", () => {
    expect(forkPoint(session, "u1")).toBe("a2");
    expect(forkPoint(session, "a2#0")).toBe("a2");
    expect(forkPoint(session, "u2")).toBe("a3");
  });
});

describe("Codex history", () => {
  it("maps turns to items with their turn ids", () => {
    const items = mapCodexTurns([
      {
        id: "turn-1",
        items: [
          { type: "userMessage", id: "i1", content: [{ type: "text", text: "Fix it" }] },
          { type: "reasoning", id: "i2", summary: [], content: [] },
          { type: "commandExecution", id: "i3", command: "npm test", aggregatedOutput: "ok", status: "completed" },
          { type: "fileChange", id: "i4", changes: [{ path: "a.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-a\n+b" }], status: "completed" },
          { type: "agentMessage", id: "i5", text: "Fixed." },
        ],
      },
    ]);
    expect(items.map((i) => [i.kind, i.id, i.turnId, i.editable])).toEqual([
      ["user", "i1", "turn-1", true],
      ["tool", "i3", "turn-1", false],
      ["tool", "i4", "turn-1", false],
      ["assistant", "i5", "turn-1", false],
    ]);
    expect(items[1]!.tool).toMatchObject({ name: "command", input: "npm test", output: "ok" });
    expect(items[2]!.patches).toEqual([{ path: "a.ts", diff: "@@ -1 +1 @@\n-a\n+b" }]);
  });
});

describe("chat session events", () => {
  afterEach(() => vi.useRealTimers());

  it("numbers events and resolves approvals by answer or by timeout fallback", async () => {
    vi.useFakeTimers();
    const events: ChatEvent[] = [];
    setChatEmitter(async (event) => {
      events.push(event);
    });
    const chat = new ChatSession("claude", "c1");
    chat.setStatus("running");
    const answered = chat.ask({ id: "q1", title: "Allow Write?", detail: "", options: [{ id: "allow", label: "Allow" }] }, "deny");
    expect(chat.requests().map((r) => r.id)).toEqual(["q1"]);
    chat.answer("q1", "allow");
    await expect(answered).resolves.toBe("allow");

    const timedOut = chat.ask({ id: "q2", title: "Allow Bash?", detail: "", options: [] }, "deny");
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    await expect(timedOut).resolves.toBe("deny");

    chat.reset();
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(events.at(-1)).toMatchObject({ reset: true });
    expect(chat.requests()).toEqual([]);
  });
});

describe("chat session answers", () => {
  it("rejects an option the request does not offer and keeps the request pending", async () => {
    setChatEmitter(async () => undefined);
    const chat = new ChatSession("codex", "c2");
    const options = [
      { id: "accept", label: "Allow" },
      { id: "decline", label: "Deny" },
    ];
    const answered = chat.ask({ id: "q1", title: "Run?", detail: "", options }, "decline");
    expect(() => chat.answer("q1", "acceptForever")).toThrow(/not an answer/);
    expect(chat.requests().map((r) => r.id)).toEqual(["q1"]);
    expect(chat.answer("q1", "accept")).toBe(true);
    await expect(answered).resolves.toBe("accept");
    expect(chat.answer("q1", "accept")).toBe(false);
  });

  it("gives each provisional user message its own id", () => {
    const ids = new Set(Array.from({ length: 50 }, () => pendingUserItem("x").id));
    expect(ids.size).toBe(50);
  });
});

describe("Claude Code executable", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agent-chats-claude-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const touch = (...parts: string[]) => {
    mkdirSync(path.join(dir, ...parts.slice(0, -1)), { recursive: true });
    writeFileSync(path.join(dir, ...parts), "");
    return path.join(dir, ...parts);
  };

  it("never returns a Windows shim and falls back to the installer's folders", () => {
    const home = path.join(dir, "home");
    touch("shims", "claude.cmd");
    touch("shims", "claude.ps1");
    expect(claudeExecutable(path.join(dir, "shims"), home, true)).toBeUndefined();
    const installed = touch("home", ".local", "bin", "claude.exe");
    expect(claudeExecutable(path.join(dir, "shims"), home, true)).toBe(installed);
    const onPath = touch("bin", "claude.exe");
    expect(claudeExecutable([path.join(dir, "shims"), path.join(dir, "bin")].join(";"), home, true)).toBe(onPath);
    // POSIX: the native installer's wrapper when PATH lacks it (macOS GUI apps).
    const local = touch("home", ".claude", "local", "claude");
    expect(claudeExecutable("", home, false)).toBe(local);
  });

  it("closes a query that does not end within the drain timeout", async () => {
    const close = vi.fn();
    const endless = {
      close,
      async *[Symbol.asyncIterator]() {
        await new Promise(() => undefined);
      },
    };
    await drainQuery(endless, 20);
    expect(close).toHaveBeenCalledTimes(1);
  });
});

// A stand-in for `codex app-server`: answers every request; `turn/start` with
// "fail" errors, "crash" exits after answering, "slow" completes the turn later.
const FAKE_APP_SERVER = `
const rl = require("readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined || m.method === undefined) return;
  const text = m.params && m.params.input ? m.params.input[0].text : "";
  if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: "t-started" } } });
  if (m.method !== "turn/start") return send({ id: m.id, result: {} });
  if (text === "fail") return send({ id: m.id, error: { message: "turn refused" } });
  const turn = { id: "turn-" + m.id, status: "completed" };
  send({ id: m.id, result: { turn } });
  if (text === "crash") {
    process.stderr.write("boom\\n");
    setTimeout(() => process.exit(3), 20);
  }
  if (text === "slow") setTimeout(() => send({ method: "turn/completed", params: { threadId: m.params.threadId, turn } }), 100);
});
`;

describe("Codex app-server", () => {
  const servers: AppServer[] = [];
  const chats: CodexChat[] = [];
  afterEach(() => {
    for (const chat of chats.splice(0)) chat.dispose();
    for (const server of servers.splice(0)) server.stop();
  });
  function codexChat(threadId: string) {
    setChatEmitter(async () => undefined);
    const server = new AppServer(process.execPath, ["-e", FAKE_APP_SERVER]);
    servers.push(server);
    const session = new ChatSession("codex", threadId);
    const chat = new CodexChat(session, threadId, server);
    chats.push(chat);
    const methods = vi.spyOn(server, "request");
    return { server, session, chat, methods: () => methods.mock.calls.map((call) => call[0]) };
  }

  it("reports a missing Codex CLI instead of crashing", async () => {
    const server = new AppServer("bb-agent-chats-no-such-cli");
    servers.push(server);
    const exits: string[] = [];
    server.onExit((message) => exits.push(message));
    await expect(server.request("thread/read", {})).rejects.toThrow("Codex CLI not found on PATH");
    expect(exits).toEqual(["Codex CLI not found on PATH"]);
  });

  it("resets its chats when the app-server exits, so the next send resumes on a new one", async () => {
    const { session, chat, methods } = codexChat("t-exit");
    await chat.send("crash");
    expect(session.status).toBe("running");
    await vi.waitFor(() => expect(session.status).toBe("error"));
    expect(session.error).toMatch(/exited \(code 3\): boom/);

    await expect(chat.send("fail")).rejects.toThrow("turn refused");
    expect(methods()).toEqual(["thread/resume", "turn/start", "thread/resume", "turn/start"]);
    expect(session).toMatchObject({ status: "error", error: "turn refused" });
    // The failed start left no turn to steer: the next send starts one.
    await chat.send("again");
    expect(methods().at(-1)).toBe("turn/start");
  });

  it("starts one turn for concurrent sends and steers it with the second", async () => {
    const { chat, methods } = codexChat("t-concurrent");
    await Promise.all([chat.send("one"), chat.send("two")]);
    expect(methods()).toEqual(["thread/resume", "turn/start", "turn/steer"]);
  });

  it("releases the thread after the running turn when the view closes during it", async () => {
    const { chat, methods } = codexChat("t-close");
    const released = vi.fn();
    chat.onReleased = released;
    await chat.send("slow");
    chat.close();
    expect(methods()).not.toContain("thread/unsubscribe");
    await vi.waitFor(() => expect(methods()).toContain("thread/unsubscribe"));
    expect(released).toHaveBeenCalledTimes(1);
  });

  it("starts a new thread in its folder and runs the first turn without a resume", async () => {
    setChatEmitter(async () => undefined);
    const server = new AppServer(process.execPath, ["-e", FAKE_APP_SERVER]);
    servers.push(server);
    const requests = vi.spyOn(server, "request");
    const { id, chat } = await startNewCodexChat("C:\\work", "Fix it", { server });
    chats.push(chat);
    expect(id).toBe("t-started");
    expect(requests.mock.calls.map((call) => call[0])).toEqual(["thread/start", "turn/start"]);
    expect(requests.mock.calls[0]![1]).toEqual({ cwd: "C:\\work", threadSource: "user" });
  });

  it("refuses a second driver for the same thread", () => {
    const { server } = codexChat("t-twice");
    expect(() => new CodexChat(new ChatSession("codex", "t-twice"), "t-twice", server)).toThrow(/already has a driver/);
  });
});

describe("system reminders", () => {
  it("are recognized as whole text blocks only", () => {
    expect(isSystemReminder("<system-reminder>\nx\n</system-reminder>")).toBe(true);
    expect(isSystemReminder("Draw a pelican")).toBe(false);
    expect(isSystemReminder("<system-reminder>x</system-reminder> and more")).toBe(false);
  });
});

describe("chat view entries", () => {
  const at = (iso: string) => ({ timestamp: iso });
  const cwd = String.raw`C:\work\repo`;

  it("keeps Claude Code thinking, times, image attachments, and paths relative to the chat folder", () => {
    const records = [
      { ...msg("user", "u1", [{ type: "image", source: { type: "base64", media_type: "image/png", data: "x" } }, { type: "text", text: "What is this?" }]), ...at("2026-11-19T10:00:00.000Z") },
      {
        ...msg("assistant", "a1", [
          { type: "thinking", thinking: "Look at the picture first." },
          { type: "thinking", thinking: "" },
          { type: "tool_use", id: "t1", name: "Read", input: { file_path: String.raw`C:\work\repo\src\a.ts` } },
        ]),
        ...at("2026-11-19T10:00:05.000Z"),
      },
    ] as SessionMessage[];
    const items = mapClaudeMessages(records, cwd);
    expect(items.map((item) => [item.kind, item.at])).toEqual([
      ["user", Date.parse("2026-11-19T10:00:00.000Z")],
      ["thinking", Date.parse("2026-11-19T10:00:05.000Z")],
      ["tool", Date.parse("2026-11-19T10:00:05.000Z")],
    ]);
    expect(items[0]!.attachments).toEqual(["Image"]);
    expect(items[1]!.text).toBe("Look at the picture first.");
    expect(items[2]!.tool!.summary).toBe(String.raw`Read src\a.ts`);
  });

  it("shows AskUserQuestion's questions with the answers given", () => {
    const question = "How should the app sign in?";
    const records = [
      msg("user", "u1", "Plan it"),
      msg("assistant", "a1", [
        { type: "tool_use", id: "q1", name: "AskUserQuestion", input: { questions: [{ question, options: [] }, { question: "Ship now?", options: [] }] } },
      ]),
      msg("user", "r1", [{ type: "tool_result", tool_use_id: "q1", content: `The user answered: "${question}"="Browser sign-in (Recommended)", "Ship now?"="No". Read the answers carefully.` }]),
    ];
    const tool = mapClaudeMessages(records).find((item) => item.kind === "tool")!;
    expect(tool.tool!.answers).toEqual([
      { question, answer: "Browser sign-in (Recommended)" },
      { question: "Ship now?", answer: "No" },
    ]);
    expect(answerQuestions([{ question: "Q?", answer: null }], "nothing")).toEqual([{ question: "Q?", answer: null }]);
  });

  it("puts a background subagent's report inside the Agent call that started it", () => {
    const report = [
      "Another Claude session sent a message:",
      '<agent-message from="task-1">',
      "[Subagent hand-back] The report follows:",
      "  Mapped the flows.",
      "</agent-message>",
    ].join("\n");
    const notification = "<task-notification>\n<task-id>task-1</task-id>\n<tool-use-id>call-1</tool-use-id>\n<summary>Agent \"Map\" finished</summary>\n</task-notification>";
    const records = [
      msg("user", "u1", "Map the flows"),
      msg("assistant", "a1", [{ type: "tool_use", id: "call-1", name: "Agent", input: { description: "Map", prompt: "Map it" } }]),
      msg("user", "r1", [{ type: "tool_result", tool_use_id: "call-1", content: "Async agent launched successfully." }]),
      { ...msg("user", "p1", [{ type: "text", text: report }]), is_meta: true } as SessionMessage,
      msg("user", "n1", notification),
      // A report from a task this chat has no call for stays its own entry.
      { ...msg("user", "p2", '<agent-message from="other">\nHello\n</agent-message>'), is_meta: true } as SessionMessage,
    ];
    const items = mapClaudeMessages(records);
    expect(items.map((item) => [item.kind, item.id])).toEqual([
      ["user", "u1"],
      ["tool", "call-1"],
      ["agent", "p2"],
    ]);
    expect(items[1]!.tool!.report).toBe("Mapped the flows.");
  });

  it("shows Codex thinking, compaction, image views, waits, and turns that did not complete", () => {
    const items = mapCodexTurns(
      [
        {
          id: "turn-1",
          status: "interrupted",
          startedAt: 1_800_000_000,
          completedAt: 1_800_000_060,
          items: [
            { type: "userMessage", id: "i1", content: [{ type: "text", text: "Read the scans" }, { type: "localImage", path: String.raw`C:\tmp\scan.png` }] },
            { type: "reasoning", id: "i2", summary: ["**Reading the scans**"], content: [] },
            { type: "reasoning", id: "i3", summary: [], content: [] },
            { type: "imageView", id: "i4", path: String.raw`C:\work\repo\docs\scan.png`, startedAtMs: 1_800_000_010_000, completedAtMs: 1_800_000_010_500 },
            { type: "sleep", id: "i5", durationMs: 25_000 },
            { type: "contextCompaction", id: "i6" },
          ],
        },
        { id: "turn-2", status: "failed", error: { message: "rate limited" }, items: [] },
        { id: "turn-3", status: "completed", items: [] },
      ],
      cwd,
    );
    expect(items.map((item) => [item.kind, item.text ?? item.tool?.summary])).toEqual([
      ["user", "Read the scans"],
      ["thinking", "**Reading the scans**"],
      ["tool", String.raw`Viewed image docs\scan.png`],
      ["tool", "Waited 25 s"],
      ["notice", "Context compacted"],
      ["notice", "Interrupted"],
      ["notice", "The turn failed: rate limited"],
    ]);
    expect(items[0]!.at).toBe(1_800_000_000_000);
    expect(items[0]!.attachments).toEqual(["scan.png"]);
    expect(items[2]!.at).toBe(1_800_000_010_500);
  });
});

describe("Codex sends", () => {
  const servers: AppServer[] = [];
  const chats: CodexChat[] = [];
  afterEach(() => {
    for (const chat of chats.splice(0)) chat.dispose();
    for (const server of servers.splice(0)) server.stop();
  });

  it("sends the picked permission preset with the next turn", async () => {
    setChatEmitter(async () => undefined);
    const server = new AppServer(process.execPath, ["-e", FAKE_APP_SERVER]);
    servers.push(server);
    const chat = new CodexChat(new ChatSession("codex", "t-perm"), "t-perm", server);
    chats.push(chat);
    const requests = vi.spyOn(server, "request");
    await expect(chat.setPermissions("full-access")).resolves.toMatchObject({ mode: "full-access", note: "Applies from your next message" });
    await expect(chat.setPermissions("anything")).rejects.toThrow(/Unknown permission mode/);
    await chat.send("Go");
    const turn = requests.mock.calls.find((call) => call[0] === "turn/start")![1] as Record<string, unknown>;
    expect(turn).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
  });

  it("sends the picked model and effort with the turn, and images by their saved paths", async () => {
    setChatEmitter(async () => undefined);
    const server = new AppServer(process.execPath, ["-e", FAKE_APP_SERVER]);
    servers.push(server);
    const requests = vi.spyOn(server, "request");
    const { chat } = await startNewCodexChat("C:\work", "Describe it", {
      server,
      options: { model: "gpt-x", effort: "high", images: [{ name: "a.png", path: "C:\data\a.png", mime: "image/png", data: "" }], files: ["C:\data\notes.md"] },
    });
    chats.push(chat);
    const turn = requests.mock.calls.find((call) => call[0] === "turn/start")![1] as Record<string, unknown>;
    expect(turn).toMatchObject({ model: "gpt-x", effort: "high" });
    expect(turn.input).toEqual([
      { type: "text", text: "Describe it\n\nAttached files:\n- C:\data\notes.md", text_elements: [] },
      { type: "localImage", path: "C:\data\a.png" },
    ]);
  });
});

describe("loading a chat during its turn", () => {
  it("adds the running turn's entries the stored history does not hold yet", () => {
    setChatEmitter(async () => undefined);
    const session = new ChatSession("claude", "s-live");
    const sent = pendingUserItem("Start the work");
    const reply = { id: "a1#0", kind: "assistant" as const, turnId: null, text: "On it", tool: null, patches: null, editable: false };
    session.upsert([sent]);
    session.upsert([reply]);
    // A new session's file is still empty: the view gets the message and the reply.
    expect(session.withLive([]).map((item) => item.id)).toEqual([sent.id, "a1#0"]);
    // Once the file holds the message, the provisional copy goes; the newer reply wins.
    const stored = [
      { ...reply, id: "u1", kind: "user" as const, text: "Start the work", editable: true },
      { ...reply, text: "On" },
    ];
    expect(session.withLive(stored).map((item) => [item.id, item.text])).toEqual([
      ["u1", "Start the work"],
      ["a1#0", "On it"],
    ]);
    // The turn ended: the stored history is complete again.
    session.reset();
    expect(session.withLive(stored)).toBe(stored);
  });
});

describe("in-place edits in open views", () => {
  it("cuts the chat from the edited message until the edited turn ends", () => {
    const events: ChatEvent[] = [];
    setChatEmitter(async (event) => {
      events.push(event);
    });
    const session = new ChatSession("claude", "s-cut");
    const item = (id: string, kind: "user" | "assistant", text: string) => ({ id, kind, turnId: null, text, tool: null, patches: null, editable: kind === "user" });
    const stored = [item("u1", "user", "ONE"), item("a1", "assistant", "ONE"), item("u2", "user", "TWO"), item("a2", "assistant", "TWO")];
    session.cut("u2");
    expect(events.at(-1)).toMatchObject({ cutFrom: "u2" });
    const sent = pendingUserItem("THREE");
    session.upsert([sent]);
    // The stored history still holds the old turn: a view loading now sees the cut chat and the edited text.
    expect(session.withLive(stored).map((entry) => entry.text)).toEqual(["ONE", "ONE", "THREE"]);
    session.reset();
    expect(session.withLive(stored)).toBe(stored);
  });
});

describe("a Claude Code chat's effort", () => {
  it("is the effort its newest reply records, read from the end of its session file", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "effort-"));
    try {
      const cwd = String.raw`C:\work\my.repo`;
      const folder = path.join(root, "C--work-my-repo");
      mkdirSync(folder);
      const line = (record: object) => JSON.stringify(record);
      writeFileSync(
        path.join(folder, "s1.jsonl"),
        [
          line({ type: "user", message: { content: "a" } }),
          line({ type: "assistant", effort: "medium", message: { content: [] } }),
          line({ type: "user", message: { content: "b" } }),
          line({ type: "assistant", effort: "high", perTurnEffort: "high", message: { content: [] } }),
          line({ type: "api-request", params: { output_config: { effort: "low" } } }),
          "",
        ].join("\n"),
      );
      expect(await lastClaudeEffort("s1", cwd, root)).toBe("high");
      // A folder named otherwise is found by the session id.
      mkdirSync(path.join(root, "elsewhere"));
      writeFileSync(path.join(root, "elsewhere", "s2.jsonl"), line({ type: "assistant", effort: "xhigh" }) + "\n");
      expect(await lastClaudeEffort("s2", cwd, root)).toBe("xhigh");
      expect(await lastClaudeEffort("s3", cwd, root)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("usage windows", () => {
  it("are named from their length", async () => {
    const { windowLabel } = await import("./codex");
    expect([300, 10_080, 1440, 2880, 60, 90, null].map(windowLabel)).toEqual(["5 hours", "Week", "1 day", "2 days", "1 hour", "90 min", "Limit"]);
  });
});

describe("permission modes", () => {
  it("reads a Claude Code chat's mode from its newest user message, and keeps a picked one", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "perm-"));
    try {
      const cwd = String.raw`C:\work\repo`;
      mkdirSync(path.join(root, "C--work-repo"));
      writeFileSync(
        path.join(root, "C--work-repo", "s1.jsonl"),
        [JSON.stringify({ type: "user", permissionMode: "default" }), JSON.stringify({ type: "user", permissionMode: "auto" }), JSON.stringify({ type: "assistant" }), ""].join("\n"),
      );
      expect(await lastClaudePermissionMode("s1", cwd, root)).toBe("auto");
      expect(await lastClaudePermissionMode("s2", cwd, root)).toBeNull();
      const chat = new ClaudeChat(new ChatSession("claude", "s-perm"), "s-perm", cwd);
      await expect(chat.setPermissionMode("acceptEdits")).resolves.toMatchObject({ mode: "acceptEdits", note: null });
      await expect(chat.setPermissionMode("everything")).rejects.toThrow(/Unknown permission mode/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names a Codex turn's approval policy and sandbox by its preset", () => {
    expect(codexPermissionPreset("on-request", "read-only")).toBe("read-only");
    expect(codexPermissionPreset("on-request", "workspace-write")).toBe("workspace");
    expect(codexPermissionPreset("never", "danger-full-access")).toBe("full-access");
    expect(codexPermissionPreset("untrusted", "workspace-write")).toBeNull();
  });
});

describe("newest session records", () => {
  it("are found in the file's end, or further back when a long turn follows them", async () => {
    const { newestRecord } = await import("./records");
    const root = mkdtempSync(path.join(tmpdir(), "records-"));
    try {
      const file = path.join(root, "rollout.jsonl");
      const filler = JSON.stringify({ type: "response_item", text: "x".repeat(1000) });
      writeFileSync(file, [JSON.stringify({ type: "turn_context", payload: { approval_policy: "never" } }), ...Array.from({ length: 700 }, () => filler), ""].join("\n"));
      const pick = (record: Record<string, unknown>) => (record.type === "turn_context" ? (record.payload as { approval_policy: string }).approval_policy : undefined);
      expect(await newestRecord(file, '"turn_context"', pick)).toBe("never");
      expect(await newestRecord(file, '"nothing"', pick)).toBeUndefined();
      expect(await newestRecord(path.join(root, "missing.jsonl"), '"turn_context"', pick)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a Claude app chat's earlier sessions", () => {
  const rec = (uuid: string, parent: string | null, type: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ type, uuid, parentUuid: parent, sessionId: "s", timestamp: `2026-11-20T00:00:${uuid.slice(-2)}Z`, ...(type === "user" || type === "assistant" ? { message: { role: type, content: `text ${uuid}` } } : {}), ...extra });

  it("joins the newest file of each stretch, then the current file, and stops at a loop of links", async () => {
    const { earlierMessages } = await import("./claude-earlier");
    const root = mkdtempSync(path.join(tmpdir(), "earlier-"));
    try {
      const file = (name: string, lines: string[]) => {
        const target = path.join(root, `${name}.jsonl`);
        writeFileSync(target, lines.join("\n") + "\n");
        return target;
      };
      // The chat's first file, then two copies of the next stretch (the newer one longer).
      const first = file("f1", [rec("u-01", null, "user"), rec("a-02", "u-01", "assistant")]);
      const boundary = rec("b-03", null, "system", { subtype: "compact_boundary", logicalParentUuid: "a-02" });
      const older = file("f2", [boundary, rec("s-04", "b-03", "user", { isCompactSummary: true }), rec("u-05", "s-04", "user")]);
      const newer = file("f3", [boundary, rec("s-04", "b-03", "user", { isCompactSummary: true }), rec("u-05", "s-04", "user"), rec("a-06", "u-05", "assistant")]);
      // The current file starts at a later compaction; its opening links loop, as the app writes them.
      const current = file("f4", [
        rec("b-07", null, "system", { subtype: "compact_boundary", logicalParentUuid: "x-09" }),
        rec("x-09", "s-08", "attachment"),
        rec("s-08", "x-09", "user", { isCompactSummary: true }),
        rec("u-10", "s-08", "user"),
      ]);
      const messages = await earlierMessages(current, [first, older, newer], new Set(["u-10"]));
      expect(messages.map((m) => m.uuid)).toEqual(["u-01", "a-02", "s-04", "u-05", "a-06", "s-08"]);
      expect((messages[2] as unknown as { isCompactSummary?: boolean }).isCompactSummary).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("are read-only, show tool calls without input and output, and keep the newest that fit", async () => {
    const { earlierView } = await import("./claude");
    const tool = (id: string): ChatItem => ({
      id,
      kind: "tool",
      turnId: null,
      text: null,
      tool: { name: "Bash", icon: "Terminal", summary: "Ran: ls", links: [], input: "x".repeat(500), output: "y".repeat(500), status: "completed" },
      patches: [{ path: "a", diff: "z".repeat(500) }],
      editable: false,
    });
    const user: ChatItem = { id: "u1", kind: "user", turnId: null, text: "Hi", tool: null, patches: null, editable: true };
    const all = earlierView([user, tool("t1")], "f");
    expect(all.map((item) => item.id)).toEqual(["u1", "t1", "earlier-f"]);
    expect(all[0]).toMatchObject({ editable: false, earlier: true });
    expect(all[1]).toMatchObject({ patches: null, tool: { input: "", output: null, summary: "Ran: ls" } });
    const one = JSON.stringify(earlierView([tool("t2")], "f")[0]).length;
    const cut = earlierView([user, tool("t1"), tool("t2")], "f", one);
    expect(cut.map((item) => item.id)).toEqual(["earlier-cut-f", "t2", "earlier-f"]);
    expect(cut[0]!.text).toBe("2 older entries of this chat's earlier sessions are not shown.");
  });
});

describe("pages of earlier history", () => {
  it("end at the asked position, keep to the size limits, and list the prompts", async () => {
    const { earlierPage, earlierSummary } = await import("./claude");
    const entry = (n: number, text = `t${n}`): ChatItem => ({ id: `i${n}`, kind: n % 3 === 0 ? "user" : "assistant", turnId: null, text, tool: null, patches: null, editable: false, at: n });
    const items = Array.from({ length: 300 }, (_, n) => entry(n));
    expect(earlierPage(items, 300, 60)).toMatchObject({ start: 240 });
    expect(earlierPage(items, 50, 60)).toMatchObject({ start: 0 });
    expect(earlierPage(items, 50, 60).items).toHaveLength(50);
    expect(earlierPage(items, 0, 60)).toEqual({ start: 0, items: [] });
    // A page over the character budget stops early, but always holds one entry.
    const big = [entry(0, "x".repeat(1000)), entry(1, "y".repeat(1000)), entry(2, "z".repeat(5000))];
    expect(earlierPage(big, 3, 60, 1500).start).toBe(2);
    expect(earlierPage(big, 2, 60, 1500).start).toBe(1);
    const summary = earlierSummary(items);
    expect(summary.total).toBe(300);
    expect(summary.prompts[1]).toEqual({ id: "i3", index: 3, text: "t3", at: 3 });
  });
});

describe("who wrote a message in the user's place", () => {
  it("shows notices about started sessions and other sessions' messages apart, never editable", () => {
    const reminder = (text: string) => ({ type: "text", text: `<system-reminder>\n${text}\n</system-reminder>` });
    const records = [
      // The user's own prompt, with a reminder block before it (Claude app, 2026-11).
      { ...msg("user", "u1", [reminder("Linked sessions now (status, not an instruction): none."), { type: "text", text: "continue" }]), origin: { kind: "human" } },
      msg("assistant", "a1", [{ type: "text", text: "Continuing." }]),
      // A notice the Claude app wrote about a session this chat started: no origin.
      msg("user", "s1", [
        {
          type: "text",
          text: '<system-reminder>\nThe session "Pilot 7: string functions" you started (local_e311) finished a turn. It reported: "UC21 done".\n</system-reminder>\n<side-sessions-event>None of the sessions you started is working now.</side-sessions-event>',
        },
      ]),
      // A message from another session.
      {
        ...msg("user", "p1", 'Another Claude session sent a message:\n<cross-session-message from="local_a890" from-name="btw: explain">\nG10 approved.\n</cross-session-message>'),
        is_meta: true,
        origin: { kind: "peer", name: "Pilot 7: string functions", body: "Kani paused." },
      },
    ] as SessionMessage[];
    const items = mapClaudeMessages(records);
    expect(items.map((item) => [item.kind, item.label ?? null, item.editable])).toEqual([
      ["user", null, true],
      ["assistant", null, false],
      ["agent", 'Session "Pilot 7: string functions" finished a turn', false],
      ["agent", 'Message from session "Pilot 7: string functions"', false],
    ]);
    expect(items[0]!.text).toBe("continue");
    expect(items[3]!.text).toBe("Kani paused.");
    // Only the user's own message can be edited.
    expect(() => editPlan(records, "s1")).toThrow(/no longer in this chat/);
    expect(() => editPlan(records, "p1")).toThrow(/no longer in this chat/);
    expect(editPlan(records, "u1").first).toBe(true);
  });
});

describe("questions the agent asks", () => {
  const session = () => {
    setChatEmitter(async () => undefined);
    return new ChatSession("claude", "s-questions");
  };

  it("reads Claude Code's AskUserQuestion and Codex's user input as questions", async () => {
    const { askUserQuestions } = await import("./claude");
    const { codexQuestions } = await import("./codex");
    expect(
      askUserQuestions({
        questions: [
          { question: "Which auth?", header: "Auth", multiSelect: false, options: [{ label: "OAuth", description: "Browser sign-in", preview: "## Flow" }, { label: "Key", description: "" }] },
          { question: "", header: "skipped", options: [] },
        ],
      }),
    ).toEqual([
      { id: "Which auth?", header: "Auth", question: "Which auth?", options: [{ label: "OAuth", description: "Browser sign-in", preview: "## Flow" }, { label: "Key", description: "" }], multiSelect: false, other: true, secret: false },
    ]);
    expect(
      codexQuestions({
        questions: [
          { id: "q1", header: "Mode", question: "Pick a mode", isOther: false, isSecret: false, options: [{ label: "Fast", description: "" }] },
          { id: "q2", header: "Token", question: "Paste the token", isOther: false, isSecret: true, options: null },
        ],
      }),
    ).toEqual([
      { id: "q1", header: "Mode", question: "Pick a mode", options: [{ label: "Fast", description: "" }], multiSelect: false, other: false, secret: false },
      { id: "q2", header: "Token", question: "Paste the token", options: [], multiSelect: false, other: true, secret: true },
    ]);
  });

  it("takes one answer per question, a choice unless typing is allowed, and every question answered", async () => {
    const chat = session();
    const questions = [
      { id: "a", header: "", question: "One?", options: [{ label: "X", description: "" }, { label: "Y", description: "" }], multiSelect: false, other: false, secret: false },
      { id: "b", header: "", question: "Many?", options: [{ label: "P", description: "" }, { label: "Q", description: "" }], multiSelect: true, other: true, secret: false },
    ];
    const pending = chat.askQuestions({ id: "r1", title: "Claude asks", detail: "", options: [], questions }, null);
    expect(chat.requests()[0]!.questions).toHaveLength(2);
    expect(() => chat.answerQuestions("r1", { a: ["Z"], b: ["P"] })).toThrow(/takes one of its choices/);
    expect(() => chat.answerQuestions("r1", { a: ["X", "Y"], b: ["P"] })).toThrow(/takes one answer/);
    expect(() => chat.answerQuestions("r1", { a: ["X"] })).toThrow(/Answer "Many\?"/);
    expect(() => chat.answerQuestions("r1", { a: ["X"], b: ["P"], c: ["?"] })).toThrow(/not a question/);
    expect(() => chat.answer("r1", "allow")).toThrow();
    expect(chat.answerQuestions("r1", { a: ["X"], b: ["P", " my own "] })).toBe(true);
    await expect(pending).resolves.toEqual({ a: ["X"], b: ["P", "my own"] });
    // Stop answers a pending form with its fallback.
    const stopped = chat.askQuestions({ id: "r2", title: "Codex asks", detail: "", options: [], questions: [questions[0]!] }, { a: ["X"] });
    chat.cancelRequests(() => "deny");
    await expect(stopped).resolves.toEqual({ a: ["X"] });
  });

  it("answers AskUserQuestion through the tool's input, joining several choices as Claude Code does", async () => {
    const chat = new ClaudeChat(session(), "s-ask", String.raw`C:\work`);
    const input = { questions: [{ question: "Which?", header: "H", multiSelect: true, options: [{ label: "A", description: "" }, { label: "B", description: "" }] }] };
    const asking = (chat as unknown as { askUserQuestion: (id: string, input: Record<string, unknown>) => Promise<unknown> }).askUserQuestion("tool-1", input);
    chat.session.answerQuestions("tool-1", { "Which?": ["A", "B"] });
    await expect(asking).resolves.toEqual({ behavior: "allow", updatedInput: { ...input, answers: { "Which?": "A, B" } } });
    const unanswered = (chat as unknown as { askUserQuestion: (id: string, input: Record<string, unknown>) => Promise<unknown> }).askUserQuestion("tool-2", input);
    chat.session.cancelRequests(() => "deny");
    await expect(unanswered).resolves.toMatchObject({ behavior: "deny" });
  });

  it("answers Codex's user input with a list per question id", async () => {
    setChatEmitter(async () => undefined);
    const server = new AppServer(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    const chat = new CodexChat(new ChatSession("codex", "t-input"), "t-input", server);
    try {
      const onRequest = (chat as unknown as { onRequest: (method: string, params: unknown) => Promise<unknown> }).onRequest.bind(chat);
      const answer = onRequest("item/tool/requestUserInput", {
        itemId: "i1",
        questions: [
          { id: "q1", header: "Mode", question: "Pick a mode", isOther: true, isSecret: false, options: [{ label: "Fast", description: "" }] },
          { id: "q2", header: "Name", question: "Name it", isOther: false, isSecret: false, options: null },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const request = chat.session.requests()[0]!;
      chat.session.answerQuestions(request.id, { q1: ["Something else"], q2: ["pilot-8"] });
      await expect(answer).resolves.toEqual({ answers: { q1: { answers: ["Something else"] }, q2: { answers: ["pilot-8"] } } });
    } finally {
      chat.dispose();
      server.stop();
    }
  });
});

describe("the Claude app's next-step box", () => {
  it("is a next-step entry with the question and the replies offered", () => {
    const records = [
      msg("user", "u1", "Go on"),
      msg("assistant", "a1", [
        { type: "tool_use", id: "w1", name: "mcp__ccd_turn__wrap_up", input: { recap: "C3a is done.", ask: "Start C5?", actions: [{ label: "Start C5" }, { label: "Not now" }] } },
      ]),
      msg("user", "r1", [{ type: "tool_result", tool_use_id: "w1", content: "Shown in the next-step box." }]),
      msg("assistant", "a2", [{ type: "text", text: "C3a is done." }]),
    ];
    const items = mapClaudeMessages(records);
    expect(items.map((item) => [item.kind, item.text])).toEqual([
      ["user", "Go on"],
      ["nextStep", "Start C5?"],
      ["assistant", "C3a is done."],
    ]);
    expect(items[1]).toMatchObject({ id: "w1", actions: ["Start C5", "Not now"], editable: false });
  });
});

describe("Codex questions that do not wait", () => {
  it("are read from the rollout, placed by time, and given the answers from the reply message", async () => {
    const { asyncQuestionCalls, withAsyncQuestions } = await import("./codex");
    const { formatQuestionReply, questionItemId } = await import("../shared/codex-questions");
    const root = mkdtempSync(path.join(tmpdir(), "rollout-"));
    try {
      const thread = "01a23cdf-3f9c-72f3-b447-65c6f08f6177";
      const line = (record: object) => JSON.stringify(record);
      writeFileSync(
        path.join(root, `rollout-2026-12-03T19-00-00-${thread}.jsonl`),
        [
          line({ timestamp: "2026-12-03T19:56:32.573Z", type: "response_item", payload: { type: "function_call", name: "request_user_input_async", call_id: "call_a", arguments: JSON.stringify({ questions: [{ title: "Who?", options: ["Invited", "Anyone"] }, { title: "How?", options: null }] }) } }),
          line({ timestamp: "2026-12-03T19:58:00.000Z", type: "response_item", payload: { type: "function_call", name: "request_user_input_async", call_id: "call_b", arguments: JSON.stringify({ questions: [{ title: "Later?", options: ["Yes", "No"] }] }) } }),
          "",
        ].join("\n"),
      );
      const calls = await asyncQuestionCalls(path.join(root, `rollout-2026-12-03T19-00-00-${thread}.jsonl`), thread);
      expect(calls.map((call) => [call.callId, call.questions])).toEqual([
        ["call_a", [{ title: "Who?", options: ["Invited", "Anyone"] }, { title: "How?", options: [] }]],
        ["call_b", [{ title: "Later?", options: ["Yes", "No"] }]],
      ]);
      const reply = formatQuestionReply([
        { questionItemId: questionItemId("call_a", 0), question: "Who?", answer: "Anyone" },
        { questionItemId: questionItemId("call_a", 1), question: "How?", answer: "Through a pull request" },
      ]);
      const entry = (id: string, kind: ChatItem["kind"], text: string, at: number): ChatItem => ({ id, kind, turnId: "t", text, tool: null, patches: null, editable: kind === "user", at });
      const items = withAsyncQuestions(
        [entry("m1", "assistant", "Asking", Date.parse("2026-12-03T19:56:30Z")), entry("m2", "assistant", "Waiting", Date.parse("2026-12-03T19:57:00Z")), entry("u1", "user", reply, Date.parse("2026-12-03T19:57:30Z"))],
        calls,
      );
      expect(items.map((item) => item.id)).toEqual(["m1", "asked-call_a", "m2", "asked-call_b"]);
      expect(items[1]!.asked).toEqual({
        questions: [
          { id: questionItemId("call_a", 0), header: "", question: "Who?", options: [{ label: "Invited", description: "" }, { label: "Anyone", description: "" }], multiSelect: false, other: true, secret: false },
          { id: questionItemId("call_a", 1), header: "", question: "How?", options: [], multiSelect: false, other: true, secret: false },
        ],
        answers: { [questionItemId("call_a", 0)]: "Anyone", [questionItemId("call_a", 1)]: "Through a pull request" },
      });
      expect(items[3]!.asked!.answers).toBeNull();
      // A reply to a call not found reads as questions and answers, and cannot be edited.
      const orphan = withAsyncQuestions([entry("u2", "user", reply, 1)], []);
      expect(orphan[0]).toMatchObject({ kind: "user", text: "Who?\n→ Anyone\n\nHow?\n→ Through a pull request", editable: false });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("are answered in the Codex app's reply format", async () => {
    const { formatQuestionReply, parseQuestionReply, questionItemId, callOfQuestion } = await import("../shared/codex-questions");
    const id = questionItemId("call_x", 1);
    expect(id).toBe('["request_user_input_async","call_x",1]');
    expect(callOfQuestion(id)).toBe("call_x");
    const message = formatQuestionReply([{ questionItemId: id, question: "Q?", answer: "A" }]);
    expect(message).toBe('<send_user_message_question_reply>\n[{"questionItemId":"[\\"request_user_input_async\\",\\"call_x\\",1]","question":"Q?","answer":"A"}]\n</send_user_message_question_reply>\n');
    expect(parseQuestionReply(message)).toEqual([{ questionItemId: id, question: "Q?", answer: "A" }]);
    expect(parseQuestionReply("Just a message")).toBeNull();
    expect(pendingUserItem(message).text).toBe("Q?\n→ A");
  });
});
