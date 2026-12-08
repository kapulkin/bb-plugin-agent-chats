// @vitest-environment jsdom
import { cleanup, fireEvent, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ChatItem, ChatState } from "../shared/contract";

const app = await loadPluginApp(() => import("../app"));
const id = "11111111-1111-4111-8111-111111111111";
const item = (kind: ChatItem["kind"], itemId: string, text: string): ChatItem => ({
  id: itemId,
  kind,
  turnId: null,
  text,
  tool: null,
  patches: null,
  editable: kind === "user",
});
const state = (seq: number, items: ChatItem[]): ChatState => ({
  items,
  status: "idle",
  error: null,
  requests: [],
  seq,
  cwd: String.raw`C:\work\repo`,
  hostId: "host_1",
});

afterEach(cleanup);

const permissionsFixture = (mode: string | null, note: string | null) => ({
  modes: [
    { id: "default", label: "Ask", description: "Asks before tools that need approval" },
    { id: "acceptEdits", label: "Accept edits", description: "File edits run without asking; other tools still ask" },
    { id: "auto", label: "Auto", description: "A classifier approves or denies each call" },
  ],
  mode,
  note,
});

function render(loads: (ChatState | Promise<ChatState>)[], extra: Record<string, (input: unknown) => unknown> = {}) {
  let load = 0;
  return renderSlot(app.navPanels[0]!, { subPath: `chat/claude/${id}` }, {
    rpc: {
      chats_list: () => ({ projects: [], warnings: [], scannedAt: 1, version: "v1" }),
      chat_load: () => loads[Math.min(load++, loads.length - 1)],
      chat_close: () => ({}),
      chat_send: () => ({}),
      chat_edit_preview: () => ({ files: ["a.txt"], note: null, startsNewChat: false }),
      chat_edit: () => ({ client: "claude", id }),
      chat_fork: () => ({ client: "claude", id: "22222222-2222-4222-8222-222222222222" }),
      chat_permissions: () => permissionsFixture("auto", null),
      chat_set_permissions: (input: unknown) => permissionsFixture((input as { mode: string }).mode, null),
      chat_models: () => ({
        models: [
          { id: "opus", label: "Opus", efforts: ["low", "high"], defaultEffort: null },
          { id: "sonnet", label: "Sonnet", efforts: [], defaultEffort: null },
        ],
        model: "opus",
        effort: null,
      }),
      ...extra,
    },
  });
}

const calls = (slot: ReturnType<typeof render>, method: string) => slot.inspection.rpcCalls.filter((c) => c.method === method);

describe("chat view", () => {
  it("shows the conversation and sends a message", async () => {
    const slot = render([state(0, [item("user", "u1", "Hello"), item("assistant", "a1", "Hi there")])]);
    expect(await slot.findByText("Hi there")).toBeTruthy();
    fireEvent.change(slot.getByLabelText("Message"), { target: { value: "Next question" } });
    fireEvent.click(slot.getByLabelText("Send"));
    await slot.findByText("Hi there");
    expect(calls(slot, "chat_send").at(-1)?.input).toEqual({ client: "claude", id, text: "Next question" });
  });

  it("applies numbered events and reloads after a gap", async () => {
    const slot = render([state(0, [item("assistant", "a1", "First")]), state(5, [item("assistant", "a1", "Reloaded")])]);
    await slot.findByText("First");
    await slot.behavior.emitRealtime("chat-events", { client: "claude", id, seq: 1, upsert: [item("assistant", "a2", "Streamed")] });
    expect(await slot.findByText("Streamed")).toBeTruthy();
    expect(calls(slot, "chat_load")).toHaveLength(1);
    await slot.behavior.emitRealtime("chat-events", { client: "claude", id, seq: 4, status: "running" });
    expect(await slot.findByText("Reloaded")).toBeTruthy();
    expect(calls(slot, "chat_load")).toHaveLength(2);
    // The view's first load attaches it; reloads do not.
    expect(calls(slot, "chat_load").map((call) => call.input)).toEqual([{ client: "claude", id, attach: true }, { client: "claude", id }]);
  });

  it("ignores stale and duplicate events without reloading", async () => {
    const slot = render([state(3, [item("assistant", "a1", "Current")])]);
    await slot.findByText("Current");
    await slot.behavior.emitRealtime("chat-events", { client: "claude", id, seq: 2, upsert: [item("assistant", "a1", "Stale")] });
    await slot.behavior.emitRealtime("chat-events", { client: "claude", id, seq: 3, upsert: [item("assistant", "a1", "Duplicate")] });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(slot.queryByText("Stale")).toBeNull();
    expect(slot.queryByText("Duplicate")).toBeNull();
    expect(calls(slot, "chat_load")).toHaveLength(1);
  });

  it("applies events that arrive while the conversation loads", async () => {
    let finish: (value: ChatState) => void = () => undefined;
    const pending = new Promise<ChatState>((resolve) => (finish = resolve));
    const slot = render([pending]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // One event the load already includes, one after it.
    await slot.behavior.emitRealtime("chat-events", { client: "claude", id, seq: 2, upsert: [item("assistant", "a1", "Old")] });
    await slot.behavior.emitRealtime("chat-events", { client: "claude", id, seq: 3, upsert: [item("assistant", "a2", "Buffered")] });
    finish(state(2, [item("assistant", "a1", "Loaded")]));
    expect(await slot.findByText("Buffered")).toBeTruthy();
    expect(slot.getByText("Loaded")).toBeTruthy();
    expect(calls(slot, "chat_load")).toHaveLength(1);
  });

  it("sends once while a send is still in flight", async () => {
    let finish: () => void = () => undefined;
    const slot = render([state(0, [item("assistant", "a1", "Hi")])], {
      chat_send: () => new Promise((resolve) => (finish = () => resolve({}))),
    });
    await slot.findByText("Hi");
    const box = slot.getByLabelText("Message");
    fireEvent.change(box, { target: { value: "First" } });
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.change(box, { target: { value: "Second" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls(slot, "chat_send").map((call) => (call.input as { text: string }).text)).toEqual(["First"]);
    finish();
  });

  it("shows another agent's message folded under its label, with no edit or fork", async () => {
    const report: ChatItem = { ...item("agent", "p1", "The flows are mapped."), label: "Subagent report" };
    const slot = render([state(0, [item("user", "u1", "Map the flows"), report])]);
    const summary = await slot.findByText("Subagent report");
    expect(summary.closest("details")?.open).toBe(false);
    expect(slot.getAllByLabelText("Edit message")).toHaveLength(1);
    expect(slot.getAllByLabelText(/Fork/)).toHaveLength(1);
  });

  it("edits a message after confirming which files are restored", async () => {
    const slot = render([state(0, [item("user", "u1", "Old text")])]);
    await slot.findByText("Old text");
    fireEvent.click(slot.getByLabelText("Edit message"));
    fireEvent.change(slot.getByLabelText("Edited message"), { target: { value: "New text" } });
    fireEvent.click(slot.getByText("Save and resend"));
    expect(await slot.findByText("a.txt")).toBeTruthy();
    fireEvent.click(slot.getByText("Rewrite"));
    await slot.findByText("Old text");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls(slot, "chat_edit").at(-1)?.input).toEqual({ client: "claude", id, messageId: "u1", text: "New text" });
  });

  it("forks from a message and opens the new chat", async () => {
    const slot = render([state(0, [item("user", "u1", "Fork me")])]);
    await slot.findByText("Fork me");
    fireEvent.click(slot.getByLabelText("Fork from here"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls(slot, "chat_fork").at(-1)?.input).toEqual({ client: "claude", id, messageId: "u1" });
    expect(slot.inspection.navigateCalls).toContainEqual(
      expect.objectContaining({ method: "toPluginPanel", path: "chats", options: { subPath: "chat/claude/22222222-2222-4222-8222-222222222222" } }),
    );
  });
});

describe("chat events", () => {
  it("skips events the state holds and asks for a reload on a gap or a reset", async () => {
    const { applyChatEvent } = await import("./chat-view");
    const base = state(4, [item("assistant", "a1", "x")]);
    expect(applyChatEvent(base, { client: "claude", id, seq: 4, status: "running" })).toBe(base);
    expect(applyChatEvent(base, { client: "claude", id, seq: 6, status: "running" })).toBeNull();
    expect(applyChatEvent(base, { client: "claude", id, seq: 5, reset: true })).toBeNull();
    expect(applyChatEvent(base, { client: "claude", id, seq: 5, status: "running" })).toMatchObject({ seq: 5, status: "running" });
  });
});

describe("code blocks", () => {
  it("normalizes line breaks and names each block distinctly", async () => {
    const { codeText, codePath } = await import("./chat-view");
    expect(codeText("a\r\nb\rc\u2028d")).toBe("a\nb\nc\nd");
    expect(codePath("toolu_01:x#1", "input.json")).toBe("toolu_01_x_1/input.json");
    expect(codePath("a", "input.json")).not.toBe(codePath("b", "input.json"));
  });

  it("explains Edit and Fork in their tooltips", async () => {
    const slot = render([state(0, [item("user", "u1", "Explain me")])]);
    await slot.findByText("Explain me");
    const edit = slot.getByLabelText("Edit message");
    fireEvent.focus(edit);
    fireEvent.pointerMove(edit);
    expect((await slot.findAllByText(/later messages are replaced, and file changes made after it are undone/)).length).toBeGreaterThan(0);
    const fork = slot.getByLabelText("Fork from here");
    fireEvent.focus(fork);
    fireEvent.pointerMove(fork);
    expect((await slot.findAllByText(/This chat stays unchanged/)).length).toBeGreaterThan(0);
  });

  it("copies the chat name from the header's context menu", async () => {
    const slot = render([state(0, [item("user", "u1", "Hello")])]);
    await slot.findByText("Hello");
    fireEvent.contextMenu(slot.getByLabelText("Chat header"));
    fireEvent.click(await slot.findByText("Copy chat name"));
    expect(await slot.findByText("Copied")).toBeTruthy();
    expect(slot.inspection.experimental_clipboardWrites.at(-1)).toEqual({ text: id });
  });

  it("opens a local file link from a message in bb's file preview", async () => {
    const slot = render([state(0, [item("assistant", "a1", "See [the proposal](bundled/tool/proposal.md#L12) and [docs](https://example.com).")])], {});
    // The test harness renders Markdown as plain text, so add the link bb's Markdown would render.
    const message = await slot.findByText(/See \[the proposal\]/);
    const link = document.createElement("a");
    link.setAttribute("href", "bundled/tool/proposal.md#L12");
    link.textContent = "the proposal";
    message.appendChild(link);
    fireEvent.click(link);
    expect(slot.inspection.navigateCalls).toContainEqual(
      expect.objectContaining({
        method: "experimental_openFilePreview",
        options: {
          target: { kind: "host", hostId: "host_1", path: String.raw`C:\work\repo\bundled\tool\proposal.md` },
          location: { kind: "line", line: 12, column: null },
        },
      }),
    );
    expect(slot.inspection.navigateCalls.some((call) => call.method === "toPluginPanel")).toBe(false);
  });

  it("opens scrolled to the end of the conversation", async () => {
    const heights = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 5000 });
    try {
      const slot = render([state(0, [item("user", "u1", "First"), item("assistant", "a1", "Last reply")])]);
      const last = await slot.findByText("Last reply");
      const scroller = last.closest(".overflow-y-auto") as HTMLElement;
      expect(scroller.scrollTop).toBe(5000);
    } finally {
      // jsdom defines scrollHeight on Element.prototype: drop the override rather than leave it for later tests.
      if (heights) Object.defineProperty(HTMLElement.prototype, "scrollHeight", heights);
      else delete (HTMLElement.prototype as unknown as { scrollHeight?: number }).scrollHeight;
    }
  });
});

describe("chat view entries", () => {
  const tool = (itemId: string, summary: string, at?: number): ChatItem => ({
    ...item("tool", itemId, ""),
    text: null,
    ...(at === undefined ? {} : { at }),
    tool: { name: "Bash", icon: "Terminal", summary, links: [], input: "{}", output: "ok", status: "completed" },
  });

  it("folds a run of tool calls into one row, live while its turn runs", async () => {
    const run = [tool("t1", "Ran: ls", 1_000), tool("t2", "Ran: git status", 61_000), tool("t3", "Read a.ts", 121_000)];
    const slot = render([state(0, [item("user", "u1", "Look around"), ...run, item("assistant", "a1", "Done looking")])]);
    expect(await slot.findByText("3 tool calls · 2 min")).toBeTruthy();
    expect(slot.getByText("3 tool calls · 2 min").closest("details")?.open).toBe(false);
    await slot.behavior.emitRealtime("chat-events", { client: "claude", id, seq: 1, status: "running", upsert: [tool("t4", "Ran: npm test")] });
    // The newest run is live: it names its latest call.
    const live = (await slot.findAllByText("Ran: npm test"))[0]!.closest("summary")!;
    expect(live.textContent).toContain("1 tool call");
  });

  it("shows Thinking… while a turn runs and nothing of it has arrived", async () => {
    const slot = render([{ ...state(0, [item("user", "u1", "Hi")]), status: "running" }]);
    expect(await slot.findByText("Thinking…")).toBeTruthy();
  });

  it("copies a reply and forks from it", async () => {
    const slot = render([state(0, [item("user", "u1", "Hi"), item("assistant", "a1#0", "Hello there")])]);
    await slot.findByText("Hello there");
    fireEvent.click(slot.getByLabelText("Copy reply"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(slot.inspection.experimental_clipboardWrites.at(-1)).toMatchObject({ text: "Hello there" });
    fireEvent.click(slot.getByLabelText("Fork from this reply"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls(slot, "chat_fork").at(-1)?.input).toEqual({ client: "claude", id, messageId: "a1#0" });
  });

  it("opens a message's actions on a long press or right-click", async () => {
    const slot = render([state(0, [item("user", "u1", "Old text")])]);
    fireEvent.contextMenu(await slot.findByText("Old text"));
    const menu = slot.getByRole("menu", { name: "Message actions" });
    expect(within(menu).getAllByRole("menuitem").map((entry) => entry.textContent)).toEqual(["Edit message", "Fork from here", "Copy message", "Cancel"]);
    fireEvent.click(within(menu).getByText("Edit message"));
    expect(slot.getByLabelText("Edited message")).toBeTruthy();
  });

  it("folds a long message until it is opened", async () => {
    const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    const slot = render([state(0, [item("user", "u1", long)])]);
    fireEvent.click(await slot.findByText("Show more"));
    expect(slot.getByText("Show less")).toBeTruthy();
  });

  it("shows a question's answers, and a subagent's report inside its call", async () => {
    const base = tool("q1", "Asked: sign-in");
    const asked: ChatItem = { ...base, tool: { ...base.tool!, name: "AskUserQuestion", answers: [{ question: "How to sign in?", answer: "Browser" }] } };
    const call = tool("g1", "Agent: Map flows");
    const agent: ChatItem = { ...call, tool: { ...call.tool!, name: "Agent", report: "Mapped." } };
    const slot = render([state(0, [item("user", "u1", "Go"), asked, item("assistant", "a1", "Asked"), agent])]);
    expect(await slot.findByText("How to sign in?")).toBeTruthy();
    expect(slot.getByText("Browser")).toBeTruthy();
    // A folded row renders its contents once opened.
    expect(slot.queryByText("Subagent report")).toBeNull();
    fireEvent.click(slot.getByText("Agent: Map flows"));
    expect(slot.getByText("Subagent report")).toBeTruthy();
    expect(slot.getByText("Mapped.")).toBeTruthy();
  });

  it("lists your messages to jump to one", async () => {
    const slot = render([state(0, [item("user", "u1", "First question"), item("assistant", "a1", "A"), item("user", "u2", "Second question")])]);
    await slot.findByText("Second question");
    fireEvent.click(slot.getByLabelText("Your messages"));
    const list = slot.getByRole("menu", { name: "Your messages" });
    expect(within(list).getAllByRole("menuitem").map((entry) => entry.textContent)).toEqual(["First question", "Second question"]);
    fireEvent.click(within(list).getByText("First question"));
    expect(slot.queryByRole("menu", { name: "Your messages" })).toBeNull();
  });

  it("sends attached files on the model and effort picked in one picker", async () => {
    const slot = render([state(0, [item("assistant", "a1", "Ready")])]);
    await slot.findByText("Ready");
    const button = await slot.findByRole("button", { name: "Model and effort" });
    expect(button.textContent).toBe("Opus");
    // Models one per line, the selected model's efforts in a row below them.
    fireEvent.click(button);
    const panel = slot.getByRole("dialog", { name: "Model and effort" });
    expect(within(within(panel).getByRole("radiogroup", { name: "Model" })).getAllByRole("radio").map((r) => [r.textContent, r.getAttribute("aria-checked")])).toEqual([
      ["Opus", "true"],
      ["Sonnet", "false"],
    ]);
    expect(within(within(panel).getByRole("radiogroup", { name: "Effort" })).getAllByRole("radio").map((r) => r.textContent)).toEqual(["low", "high"]);
    fireEvent.click(within(panel).getByRole("radio", { name: "high" }));
    // Picking an effort closes the panel; the button names both.
    expect(slot.queryByRole("dialog", { name: "Model and effort" })).toBeNull();
    expect(button.textContent).toBe("Opus · high");
    fireEvent.change(slot.getByLabelText("Files to attach"), { target: { files: [new File(["# notes"], "notes.md", { type: "text/markdown" })] } });
    expect(await slot.findByText("notes.md")).toBeTruthy();
    fireEvent.change(slot.getByLabelText("Message"), { target: { value: "Read the notes" } });
    fireEvent.click(slot.getByLabelText("Send"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls(slot, "chat_send").at(-1)?.input).toEqual({
      client: "claude",
      id,
      text: "Read the notes",
      effort: "high",
      attachments: [{ name: "notes.md", mime: "text/markdown", data: btoa("# notes") }],
    });
    // Picking another model keeps the panel open and drops the effort; this model has none.
    fireEvent.click(button);
    fireEvent.click(within(slot.getByRole("dialog", { name: "Model and effort" })).getByRole("radio", { name: "Sonnet" }));
    expect(within(slot.getByRole("dialog", { name: "Model and effort" })).queryByRole("radiogroup", { name: "Effort" })).toBeNull();
    expect(button.textContent).toBe("Sonnet");
    fireEvent.keyDown(slot.getByRole("dialog", { name: "Model and effort" }), { key: "Escape" });
    expect(slot.queryByRole("dialog", { name: "Model and effort" })).toBeNull();
  });
});

describe("chat rows", () => {
  it("separates days, folds runs of work, and says how long each finished turn took", async () => {
    const { chatRows, spanLabel, dayLabel } = await import("./chat-items");
    const day1 = Date.parse("2026-11-18T10:00:00");
    const day2 = Date.parse("2026-11-19T09:00:00");
    const at = (entry: ChatItem, time: number): ChatItem => ({ ...entry, at: time });
    const rows = chatRows(
      [
        at(item("user", "u1", "a"), day1),
        at({ ...item("tool", "t1", ""), text: null }, day1 + 30_000),
        at(item("thinking", "k1", "hm"), day1 + 60_000),
        at(item("assistant", "a1", "b"), day1 + 90_000),
        at(item("user", "u2", "c"), day2),
        at({ ...item("tool", "t2", ""), text: null }, day2 + 2_000),
      ],
      false,
      day2,
    );
    expect(rows.map((row) => row.kind)).toEqual(["date", "item", "work", "item", "took", "date", "item", "item"]);
    expect(rows.find((row) => row.kind === "took")).toMatchObject({ ms: 90_000 });
    expect(rows.filter((row) => row.kind === "date").map((row) => (row as { label: string }).label)).toEqual(["Yesterday", "Today"]);
    expect([spanLabel(45_000), spanLabel(252_000), spanLabel(3_900_000)]).toEqual(["45 s", "4 min 12 s", "1 h 5 min"]);
    expect(dayLabel(day1, day2)).toBe("Yesterday");
  });
});

describe("chat title", () => {
  it("shows a new chat's name once the listing has it", async () => {
    const slot = render([state(0, [item("user", "u1", "Start the work")])]);
    await slot.findByText("Start the work");
    await slot.behavior.emitRealtime("chats-changed", {
      from: "v1",
      to: "v2",
      reload: false,
      projects: { upsert: [], remove: [] },
      chats: { upsert: [{ client: "claude", id, title: "Generated name", updatedAt: 1, parentId: null, projectKey: "k" }], remove: [] },
      warnings: [],
    });
    expect(await slot.findByText("Generated name")).toBeTruthy();
  });
});

describe("in-place edit", () => {
  it("drops the edited message and what follows, then shows the edited text in its place", async () => {
    const slot = render([state(0, [item("user", "u1", "ONE"), item("assistant", "a1", "Reply ONE"), item("user", "u2", "TWO"), item("assistant", "a2", "Reply TWO")])]);
    await slot.findByText("Reply TWO");
    await slot.behavior.emitRealtime("chat-events", { client: "claude", id, seq: 1, cutFrom: "u2" });
    await slot.behavior.emitRealtime("chat-events", { client: "claude", id, seq: 2, status: "running", upsert: [item("user", "pending-1", "THREE")] });
    expect(await slot.findByText("THREE")).toBeTruthy();
    expect(slot.queryByText("TWO")).toBeNull();
    expect(slot.queryByText("Reply TWO")).toBeNull();
    expect(slot.getByText("Reply ONE")).toBeTruthy();
  });
});

describe("Enter in the message box", () => {
  it("sends on a desktop, and breaks the line on a touch screen where the Send button sends", async () => {
    const original = window.matchMedia;
    const pointer = (coarse: boolean) => {
      window.matchMedia = ((query: string) => ({ matches: coarse && query.includes("coarse"), media: query })) as unknown as typeof window.matchMedia;
    };
    try {
      pointer(false);
      const slot = render([state(0, [item("assistant", "a1", "Ready")])]);
      await slot.findByText("Ready");
      fireEvent.change(slot.getByLabelText("Message"), { target: { value: "Desktop" } });
      fireEvent.keyDown(slot.getByLabelText("Message"), { key: "Enter" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(calls(slot, "chat_send")).toHaveLength(1);

      pointer(true);
      fireEvent.change(slot.getByLabelText("Message"), { target: { value: "Phone" } });
      fireEvent.keyDown(slot.getByLabelText("Message"), { key: "Enter" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(calls(slot, "chat_send")).toHaveLength(1);
      fireEvent.click(slot.getByLabelText("Send"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(calls(slot, "chat_send").at(-1)?.input).toMatchObject({ text: "Phone" });
    } finally {
      window.matchMedia = original;
    }
  });
});

describe("usage limits in the header menu", () => {
  it("shows each window as a ring with the percent used", async () => {
    const resets = Date.now() + 90 * 60_000;
    const slot = render([state(0, [item("user", "u1", "Hello")])], {
      chat_quota: () => ({ windows: [{ label: "5 hours", usedPercent: 21, resetsAt: resets }, { label: "Week", usedPercent: 23, resetsAt: null }], note: null }),
    });
    await slot.findByText("Hello");
    fireEvent.contextMenu(slot.getByLabelText("Chat header"));
    expect(await slot.findByRole("meter", { name: "5 hours: 21% used" })).toBeTruthy();
    expect(slot.getByRole("meter", { name: "Week: 23% used" })).toBeTruthy();
    expect(slot.getByText("21%")).toBeTruthy();
    expect(slot.getByText(/Resets in 1 h 30 min|Resets in 1 h 29 min/)).toBeTruthy();
    expect(calls(slot, "chat_quota").at(-1)?.input).toEqual({ client: "claude" });
  });

  it("says why there are no limits", async () => {
    const slot = render([state(0, [item("user", "u1", "Hello")])], {
      chat_quota: () => ({ windows: [], note: "Claude Code reports no plan limits for this account" }),
    });
    await slot.findByText("Hello");
    fireEvent.contextMenu(slot.getByLabelText("Chat header"));
    expect(await slot.findByText("Claude Code reports no plan limits for this account")).toBeTruthy();
  });
});

describe("composer on a phone", () => {
  it("is one line beside Send until focused, then shows its controls on one line with Send", async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: query.includes("coarse"), media: query })) as unknown as typeof window.matchMedia;
    try {
      const slot = render([state(0, [item("assistant", "a1", "Ready")])]);
      await slot.findByText("Ready");
      const box = slot.getByLabelText("Message");
      expect(box.className).toContain("max-h-8");
      expect(slot.queryByLabelText("Attach files")).toBeNull();
      expect(slot.getByLabelText("Send")).toBeTruthy();
      fireEvent.focus(box);
      expect(slot.getByLabelText("Message")).toBe(box);
      expect(box.className).not.toContain("max-h-8");
      expect(slot.getByLabelText("Attach files")).toBeTruthy();
      expect(await slot.findByRole("button", { name: "Model and effort" })).toBeTruthy();
      // Focus moving to a composer control keeps it open; leaving the composer collapses it.
      fireEvent.blur(box, { relatedTarget: slot.getByLabelText("Send") });
      expect(slot.getByLabelText("Attach files")).toBeTruthy();
      fireEvent.blur(box, { relatedTarget: document.body });
      expect(slot.queryByLabelText("Attach files")).toBeNull();
    } finally {
      window.matchMedia = original;
    }
  });
});

describe("permissions in the header menu", () => {
  it("lists the client's modes with the chat's own selected, and switches on a pick", async () => {
    const slot = render([state(0, [item("user", "u1", "Hello")])]);
    await slot.findByText("Hello");
    fireEvent.contextMenu(slot.getByLabelText("Chat header"));
    const auto = await slot.findByRole("menuitemradio", { name: /^Auto/ });
    expect(auto.getAttribute("aria-checked")).toBe("true");
    expect(slot.getByRole("menuitemradio", { name: /^Accept edits/ }).getAttribute("aria-checked")).toBe("false");
    fireEvent.click(slot.getByRole("menuitemradio", { name: /^Accept edits/ }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls(slot, "chat_set_permissions").at(-1)?.input).toEqual({ client: "claude", id, mode: "acceptEdits" });
    expect(await slot.findByText("Permissions: Accept edits")).toBeTruthy();
  });

  it("says when a mode takes effect later", async () => {
    const slot = render([state(0, [item("user", "u1", "Hello")])], {
      chat_set_permissions: () => permissionsFixture("acceptEdits", "Applies from your next message"),
    });
    await slot.findByText("Hello");
    fireEvent.contextMenu(slot.getByLabelText("Chat header"));
    fireEvent.click(await slot.findByRole("menuitemradio", { name: /^Accept edits/ }));
    expect(await slot.findByText("Permissions: Accept edits · Applies from your next message")).toBeTruthy();
  });
});

describe("earlier sessions in the view", () => {
  it("offers copy but not fork on a reply from an earlier session", async () => {
    const slot = render([state(0, [{ ...item("assistant", "a0#0", "Earlier reply"), earlier: true }, item("assistant", "a1#0", "Current reply")])]);
    await slot.findByText("Earlier reply");
    expect(slot.getAllByLabelText("Copy reply")).toHaveLength(2);
    expect(slot.getAllByLabelText("Fork from this reply")).toHaveLength(1);
  });
});

describe("long chats", () => {
  const earlierItem = (index: number): ChatItem => ({ ...item(index % 2 === 0 ? "user" : "assistant", `e${index}`, `Earlier ${index}`), editable: false, earlier: true });
  const earlierPage = (input: unknown) => {
    const { end, limit } = input as { end: number; limit?: number };
    const start = Math.max(0, end - (limit ?? 60));
    return { start, items: Array.from({ length: end - start }, (_, i) => earlierItem(start + i)) };
  };
  const withEarlier = (total: number): ChatState => ({
    ...state(0, [item("user", "u1", "Current question"), item("assistant", "a1", "Current answer")]),
    earlier: { total, prompts: [{ id: "e500", index: 500, text: "Earlier 500" }] },
  });
  const scroller = () => document.querySelector<HTMLDivElement>("div.flex-1.overflow-y-auto")!;

  it("opens with the current part, and fetches the page before as the reader nears the top", async () => {
    const slot = render([withEarlier(1000)], { chat_earlier: earlierPage });
    await slot.findByText("Current answer");
    expect(calls(slot, "chat_earlier")).toHaveLength(0);
    fireEvent.scroll(scroller());
    await slot.findByText("Earlier 999");
    expect(calls(slot, "chat_earlier").map((c) => c.input)).toEqual([{ client: "claude", id, end: 1000, limit: 60 }]);
    expect(slot.queryByText("Earlier 939")).toBeNull();
  });

  it("renders only the rows near the visible area of a long chat", async () => {
    const many = Array.from({ length: 2000 }, (_, i) => item(i % 2 === 0 ? "user" : "assistant", `m${i}`, `Message ${i}`));
    const slot = render([state(0, many)]);
    await slot.findByText("Message 1999");
    const mounted = document.querySelectorAll("[data-row-key]").length;
    expect(mounted).toBeGreaterThan(0);
    expect(mounted).toBeLessThanOrEqual(150);
    expect(slot.queryByText("Message 0")).toBeNull();
  });

  it("fetches the page holding an earlier prompt picked in Your messages", async () => {
    const slot = render([withEarlier(1000)], { chat_earlier: earlierPage });
    await slot.findByText("Current answer");
    fireEvent.click(slot.getByLabelText("Your messages"));
    fireEvent.click(within(slot.getByRole("menu", { name: "Your messages" })).getByText("Earlier 500"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const first = calls(slot, "chat_earlier")[0]?.input as { end: number; limit: number };
    expect(first.end).toBe(1000);
    expect(1000 - first.limit).toBeLessThanOrEqual(500);
  });
});

describe("a chat working in another client", () => {
  it("reloads on a reset, and opens the session the chat moved to", async () => {
    const slot = render([state(0, [item("assistant", "a1", "ONE")]), state(1, [item("assistant", "a1", "ONE"), item("assistant", "a2", "TWO")])]);
    await slot.findByText("ONE");
    await slot.behavior.emitRealtime("chat-events", { client: "claude", id, seq: 1, reset: true });
    expect(await slot.findByText("TWO")).toBeTruthy();
    const moved = "33333333-3333-4333-8333-333333333333";
    await slot.behavior.emitRealtime("chat-events", { client: "claude", id, seq: 2, movedTo: moved });
    expect(slot.inspection.navigateCalls).toContainEqual(
      expect.objectContaining({ method: "toPluginPanel", path: "chats", options: { subPath: `chat/claude/${moved}` } }),
    );
  });
});

describe("questions in the view", () => {
  const asking = (): ChatState => ({
    ...state(0, [item("user", "u1", "Plan it")]),
    status: "running",
    requests: [
      {
        id: "tool-1",
        title: "Claude asks",
        detail: "",
        options: [],
        questions: [
          { id: "Which auth?", header: "Auth", question: "Which auth?", options: [{ label: "OAuth", description: "Browser sign-in", preview: "Sign-in **flow**" }, { label: "Key", description: "" }], multiSelect: false, other: true, secret: false },
          { id: "Which checks?", header: "Checks", question: "Which checks?", options: [{ label: "Lint", description: "" }, { label: "Tests", description: "" }], multiSelect: true, other: true, secret: false },
        ],
      },
    ],
  });

  it("answers several questions one at a time, with choices and an answer of the user's own", async () => {
    const slot = render([asking()]);
    const form = await slot.findByRole("alertdialog", { name: "Claude asks" });
    expect(within(form).getByText("1 of 2")).toBeTruthy();
    const submit = () => within(form).queryByRole("button", { name: "Submit answers" });
    fireEvent.click(within(form).getByRole("radio", { name: /OAuth/ }));
    expect(within(form).getByLabelText("Preview").textContent).toContain("flow");
    fireEvent.click(within(form).getByRole("button", { name: "Next" }));
    expect(submit()?.hasAttribute("disabled")).toBe(true);
    fireEvent.click(within(form).getByRole("checkbox", { name: /Tests/ }));
    fireEvent.click(within(form).getByRole("checkbox", { name: /Other/ }));
    fireEvent.change(within(form).getByLabelText("Your answer"), { target: { value: "Type checks" } });
    expect(within(form).getByRole("tab", { name: /Auth/ }).getAttribute("aria-selected")).toBe("false");
    fireEvent.click(submit()!);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls(slot, "chat_answer").at(-1)?.input).toEqual({
      client: "claude",
      id,
      requestId: "tool-1",
      answers: { "Which auth?": ["OAuth"], "Which checks?": ["Tests", "Type checks"] },
    });
  });

  it("takes typed text where a question has no choices, hidden for a secret", async () => {
    const slot = render([
      {
        ...state(0, [item("user", "u1", "Go")]),
        status: "running",
        requests: [
          { id: "r1", title: "Codex asks", detail: "", options: [], questions: [{ id: "q1", header: "Token", question: "Paste the token", options: [], multiSelect: false, other: true, secret: true }] },
        ],
      },
    ]);
    const form = await slot.findByRole("alertdialog", { name: "Codex asks" });
    const box = within(form).getByLabelText("Your answer") as HTMLInputElement;
    expect(box.type).toBe("password");
    fireEvent.change(box, { target: { value: "abc" } });
    fireEvent.click(within(form).getByRole("button", { name: "Submit answers" }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls(slot, "chat_answer").at(-1)?.input).toMatchObject({ requestId: "r1", answers: { q1: ["abc"] } });
  });
});

describe("next-step box", () => {
  const box = (itemId: string): ChatItem => ({ ...item("assistant", itemId, ""), kind: "nextStep", text: "Start C5?", actions: ["Start C5", "Not now"] });

  it("sends a pressed reply as the user's message while it waits for one", async () => {
    const slot = render([state(0, [item("user", "u1", "Go on"), box("w1"), item("assistant", "a1#0", "C3a is done.")])]);
    const group = await slot.findByRole("group", { name: "Next step" });
    fireEvent.click(within(group).getByRole("button", { name: "Start C5" }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls(slot, "chat_send").at(-1)?.input).toEqual({ client: "claude", id, text: "Start C5" });
  });

  it("shows an answered box as a line with the replies that were offered", async () => {
    const slot = render([state(0, [box("w1"), item("user", "u2", "Not now"), item("assistant", "a2#0", "Ok.")])]);
    await slot.findByText("Ok.");
    expect(slot.queryByRole("group", { name: "Next step" })).toBeNull();
    expect(slot.getByText("Start C5? · Start C5 / Not now")).toBeTruthy();
  });
});

describe("Codex questions that do not wait, in the view", () => {
  const question = (index: number, options: string[]) => ({ id: `["request_user_input_async","call_a",${index}]`, header: "", question: `Q${index}?`, options: options.map((label) => ({ label, description: "" })), multiSelect: false, other: true, secret: false });
  const asked = (answers: Record<string, string> | null): ChatItem => ({ ...item("assistant", "asked-call_a", ""), kind: "asked", text: null, asked: { questions: [question(0, ["Yes", "No"])], answers } });

  it("answers an open one with the Codex app's reply message", async () => {
    const slot = render([{ ...state(0, [item("user", "u1", "Go"), asked(null)]), status: "running" }]);
    const form = await slot.findByRole("alertdialog", { name: "Codex asks" });
    fireEvent.click(within(form).getByRole("radio", { name: /Other/ }));
    fireEvent.change(within(form).getByLabelText("Your answer"), { target: { value: "Maybe later" } });
    fireEvent.click(within(form).getByRole("button", { name: "Submit answers" }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls(slot, "chat_send").at(-1)?.input).toMatchObject({
      text: '<send_user_message_question_reply>\n[{"questionItemId":"[\\"request_user_input_async\\",\\"call_a\\",0]","question":"Q0?","answer":"Maybe later"}]\n</send_user_message_question_reply>\n',
    });
  });

  it("shows an answered one with its answers", async () => {
    const slot = render([state(0, [asked({ '["request_user_input_async","call_a",0]': "Yes" })])]);
    expect(await slot.findByText("Codex asked")).toBeTruthy();
    expect(slot.getByText("Q0?")).toBeTruthy();
    expect(slot.getByText("Yes")).toBeTruthy();
    expect(slot.queryByRole("alertdialog")).toBeNull();
  });
});
