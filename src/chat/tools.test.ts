import { describe, expect, it } from "vitest";
import { innerCommand, presentClaudeTool, presentCodexWebSearch, presentFileChange, presentNamedTool, programName, relativePaths, resultText } from "./tools";

describe("tool rows", () => {
  it("summarizes Codex web searches and keeps their links", () => {
    const opened = presentCodexWebSearch({
      query: "https://example.com/docs/vault",
      action: { type: "openPage", url: "https://example.com/docs/vault" },
      results: [{ type: "text_result", domain: "example.com", url: "https://example.com/docs/vault", snippet: "…" }],
    });
    expect(opened).toEqual({
      icon: "Globe",
      summary: "Opened https://example.com/docs/vault",
      links: [{ title: "example.com", url: "https://example.com/docs/vault" }],
    });
    expect(presentCodexWebSearch({ query: "PCI DSS 4.0.1 vault", action: { type: "search" } }).summary).toBe("Searched: PCI DSS 4.0.1 vault");
  });

  it("unwraps shell wrappers to the command that ran", () => {
    expect(innerCommand(`"C:\\x\\pwsh.exe" -Command 'Get-Content AGENTS.md; git status'`)).toBe("Get-Content AGENTS.md; git status");
    expect(innerCommand("/bin/bash -lc 'ls -la'")).toBe("ls -la");
    expect(innerCommand("npm test")).toBe("npm test");
  });

  it("names files, Claude tools, and MCP tools", () => {
    expect(presentFileChange(["C:\\a\\x.md", "/b/y.json"]).summary).toBe("Edited 2 files: x.md, y.json");
    expect(presentClaudeTool("Read", { file_path: "a.txt" }).summary).toBe("Read a.txt");
    expect(presentClaudeTool("WebFetch", { url: "https://example.com" })).toMatchObject({ icon: "Globe", links: [{ url: "https://example.com" }] });
    expect(presentNamedTool("codex_app.open_in_codex", { target: { path: "x" } }).summary).toBe("codex_app.open_in_codex");
  });

  it("shows the text of MCP results instead of their JSON envelope", () => {
    expect(resultText({ content: [{ type: "text", text: "Done." }], structuredContent: null })).toBe("Done.");
    expect(resultText("plain")).toBe("plain");
  });
});

describe("commands and paths", () => {
  it("unwraps PowerShell run with a double-quoted script, and shows a program by its name", () => {
    const pwsh = String.raw`"C:\Users\me\.cache\codex-runtimes\codex-primary-runtime\dependencies\native\powershell\pwsh.exe"`;
    expect(innerCommand(`${pwsh} -Command "rg -n 'x' a.md"`)).toBe("rg -n 'x' a.md");
    expect(innerCommand(`${pwsh} -Command 'Get-Content a.md'`)).toBe("Get-Content a.md");
    expect(programName(String.raw`"C:\Program Files\nodejs\node.exe" build.js --watch`)).toBe("node build.js --watch");
    expect(programName("/usr/local/bin/python3 -m pytest")).toBe("python3 -m pytest");
    expect(programName("npm test")).toBe("npm test");
  });

  it("writes paths inside the chat folder relative to it, and keeps cd", () => {
    const cwd = String.raw`C:\Users\me\repo`;
    expect(relativePaths(String.raw`Read C:\Users\me\repo\src\a.ts`, cwd)).toBe(String.raw`Read src\a.ts`);
    expect(relativePaths("Ran: cd /c/Users/me/repo/bundled && ls", cwd)).toBe("Ran: cd bundled && ls");
    expect(relativePaths("Ran: cd /c/Users/me/repo; git status", cwd)).toBe("Ran: cd .; git status");
    expect(relativePaths("Edited c:/users/me/repo/README.md", cwd)).toBe("Edited README.md");
    expect(relativePaths(String.raw`Read C:\Users\me\repository\a.ts`, cwd)).toBe(String.raw`Read C:\Users\me\repository\a.ts`);
    expect(relativePaths("Read /home/me/repo/src/a.ts", "/home/me/repo")).toBe("Read src/a.ts");
    expect(relativePaths("Read /home/me/repo/src/a.ts", null)).toBe("Read /home/me/repo/src/a.ts");
  });
});
