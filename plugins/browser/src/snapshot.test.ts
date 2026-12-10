import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { clipText, formatConsoleLogs, formatNetworkLogs, formatSnapshot } from "./snapshot.ts";
import type { ConsoleEntry, NetworkEntry } from "./contract.ts";

describe("formatSnapshot", () => {
  it("renders indented semantic outline with refs and state flags", () => {
    const result = formatSnapshot([
      { depth: 0, role: "main", name: "" },
      { depth: 1, role: "heading", name: "Sign in" },
      { depth: 1, role: "textbox", name: "Email", ref: "e1", value: "alice@example.com" },
      { depth: 1, role: "checkbox", name: "Remember me", ref: "e2", checked: true },
      { depth: 1, role: "button", name: "Continue", ref: "e3", disabled: true },
      { depth: 1, role: "link", name: "Reset", ref: "e4", href: "/reset" },
    ]);
    assert.equal(result.truncated, false);
    assert.equal(
      result.content,
      [
        "- main",
        '  - heading "Sign in"',
        '  - [e1] textbox "Email" value="alice@example.com"',
        '  - [e2] checkbox "Remember me" checked',
        '  - [e3] button "Continue" disabled',
        '  - [e4] link "Reset" href="/reset"',
      ].join("\n"),
    );
  });

  it("truncates cleanly when exceeding character budget", () => {
    const nodes = Array.from({ length: 30 }, (_, i) => ({
      depth: 0,
      role: "button",
      name: `Action number ${i}`,
      ref: `e${i + 1}`,
    }));
    const result = formatSnapshot(nodes, 120);
    assert.equal(result.truncated, true);
    assert.ok(result.content.length <= 120);
  });
});

describe("clipText and diagnostic log formatters", () => {
  it("normalizes newlines and clips over-budget text", () => {
    const result = clipText("a\r\n\r\n\r\n\r\nb", 10);
    assert.equal(result.content, "a\n\nb");
    assert.equal(result.truncated, false);
    assert.deepEqual(clipText("abcdefghij", 5), { content: "abcde", truncated: true });
  });

  it("filters console logs by error/warning when onlyErrors is true", () => {
    const entries: ConsoleEntry[] = [
      { id: 1, timestamp: 1700000000000, level: "log", text: "boot", location: null },
      { id: 2, timestamp: 1700000001000, level: "warning", text: "deprecated", location: "app.js:12" },
      { id: 3, timestamp: 1700000002000, level: "pageerror", text: "boom", location: null },
    ];
    const filtered = formatConsoleLogs(entries, { onlyErrors: true });
    assert.equal(filtered.truncated, false);
    assert.ok(!filtered.content.includes("boot"));
    assert.ok(filtered.content.includes("WARNING: deprecated (app.js:12)"));
    assert.ok(filtered.content.includes("PAGEERROR: boom"));
  });

  it("filters failed and 4xx/5xx network entries when onlyErrors is true", () => {
    const entries: NetworkEntry[] = [
      { id: 1, timestamp: 1, method: "GET", url: "http://localhost:3000/", resourceType: "document", status: 200, ok: true, error: null, durationMs: 12 },
      { id: 2, timestamp: 2, method: "POST", url: "http://localhost:3000/api", resourceType: "fetch", status: 500, ok: false, error: null, durationMs: 45 },
      { id: 3, timestamp: 3, method: "GET", url: "http://localhost:3000/dead", resourceType: "xhr", status: null, ok: false, error: "net::ERR_CONNECTION_REFUSED", durationMs: 5 },
    ];
    const filtered = formatNetworkLogs(entries, { onlyErrors: true });
    assert.ok(!filtered.content.includes("200"));
    assert.ok(filtered.content.includes("POST 500 [fetch] 45ms http://localhost:3000/api"));
    assert.ok(filtered.content.includes("GET FAILED(net::ERR_CONNECTION_REFUSED) [xhr] 5ms http://localhost:3000/dead"));
  });
});
