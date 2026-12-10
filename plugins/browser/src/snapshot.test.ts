import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildEvalWrapper,
  clipText,
  formatCdpRemoteObject,
  formatConsoleLogs,
  formatDomInspect,
  formatNetworkDetail,
  formatNetworkLogs,
  formatSnapshot,
} from "./snapshot.ts";
import type { ConsoleEntry, NetworkDetail, NetworkEntry } from "./contract.ts";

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

  it("filters console logs by error/warning, sinceId, and substring", () => {
    const entries: ConsoleEntry[] = [
      { id: 1, timestamp: 1700000000000, level: "log", text: "boot", location: null },
      { id: 2, timestamp: 1700000001000, level: "warning", text: "deprecated api", location: "app.js:12" },
      { id: 3, timestamp: 1700000002000, level: "pageerror", text: "boom", location: "main.js:99" },
    ];
    const filtered = formatConsoleLogs(entries, { onlyErrors: true });
    assert.equal(filtered.truncated, false);
    assert.equal(filtered.totalCount, 2);
    assert.equal(filtered.lastId, 3);
    assert.ok(!filtered.content.includes("boot"));
    assert.ok(filtered.content.includes("[#2 "));
    assert.ok(filtered.content.includes("WARNING: deprecated api (app.js:12)"));
    assert.ok(filtered.content.includes("PAGEERROR: boom (main.js:99)"));

    const incremental = formatConsoleLogs(entries, { sinceId: 2 });
    assert.equal(incremental.totalCount, 1);
    assert.ok(incremental.content.includes("[#3 "));
    assert.ok(!incremental.content.includes("[#2 "));

    const byFilter = formatConsoleLogs(entries, { filter: "DEPRECATED" });
    assert.equal(byFilter.totalCount, 1);
    assert.ok(byFilter.content.includes("deprecated api"));
  });

  it("filters network entries by error, sinceId, resourceType, and URL substring", () => {
    const entries: NetworkEntry[] = [
      { id: 1, timestamp: 1, method: "GET", url: "http://localhost:3000/", resourceType: "document", status: 200, ok: true, error: null, durationMs: 12 },
      { id: 2, timestamp: 2, method: "POST", url: "http://localhost:3000/api/orders", resourceType: "fetch", status: 500, ok: false, error: null, durationMs: 45 },
      { id: 3, timestamp: 3, method: "GET", url: "http://localhost:3000/dead", resourceType: "xhr", status: null, ok: false, error: "net::ERR_CONNECTION_REFUSED", durationMs: 5 },
    ];
    const filtered = formatNetworkLogs(entries, { onlyErrors: true });
    assert.equal(filtered.totalCount, 2);
    assert.equal(filtered.lastId, 3);
    assert.ok(!filtered.content.includes("200"));
    assert.ok(filtered.content.includes("[#2] POST 500 [fetch] 45ms http://localhost:3000/api/orders"));
    assert.ok(filtered.content.includes("[#3] GET FAILED(net::ERR_CONNECTION_REFUSED) [xhr] 5ms http://localhost:3000/dead"));

    const onlyFetch = formatNetworkLogs(entries, { resourceType: "fetch", filter: "orders" });
    assert.equal(onlyFetch.totalCount, 1);
    assert.ok(onlyFetch.content.includes("[#2]"));
  });

  it("formats single network request detail with headers and bodies", () => {
    const detail: NetworkDetail = {
      id: 7,
      timestamp: 100,
      method: "POST",
      url: "http://localhost:3000/api/login",
      resourceType: "fetch",
      status: 401,
      statusText: "Unauthorized",
      ok: false,
      error: null,
      durationMs: 28,
      mimeType: "application/json",
      requestHeaders: { "content-type": "application/json" },
      requestBody: '{"user":"alice"}',
      responseHeaders: { "content-type": "application/json" },
      responseBody: '{"error":"invalid credentials"}',
      bodyTruncated: false,
    };
    const formatted = formatNetworkDetail(detail);
    assert.equal(formatted.truncated, false);
    assert.ok(formatted.content.includes("Request #7: POST http://localhost:3000/api/login"));
    assert.ok(formatted.content.includes("Status: 401 Unauthorized"));
    assert.ok(formatted.content.includes('{"user":"alice"}'));
    assert.ok(formatted.content.includes('{"error":"invalid credentials"}'));
  });

  it("formats DOM diagnostic output including hit-test occlusion and styles", () => {
    const out = formatDomInspect({
      tag: "button",
      id: "submit-btn",
      className: "primary large",
      role: "button",
      rect: { x: 10, y: 20, width: 120, height: 40 },
      inViewport: true,
      visible: true,
      disabled: false,
      overflow: { scrollWidth: 120, clientWidth: 120, scrollHeight: 40, clientHeight: 40 },
      hitTest: "covered by <div.modal-backdrop>",
      styles: { display: "inline-flex", zIndex: "10" },
      html: '<button id="submit-btn">Save</button>',
      htmlTruncated: false,
    });
    assert.ok(out.content.includes("<button#submit-btn.primary.large>"));
    assert.ok(out.content.includes("hitTest=covered by <div.modal-backdrop>"));
    assert.ok(out.content.includes("zIndex: 10"));
  });
});

describe("CDP remote object formatting and eval wrapper", () => {
  it("formats object and array previews cleanly", () => {
    assert.equal(formatCdpRemoteObject({ value: "hello" }), "hello");
    assert.equal(formatCdpRemoteObject({ subtype: "null" }), "null");
    assert.equal(
      formatCdpRemoteObject({
        type: "object",
        preview: {
          type: "object",
          overflow: false,
          properties: [
            { name: "ok", type: "boolean", value: "true" },
            { name: "msg", type: "string", value: "done" },
          ],
        },
      }),
      '{ok: true, msg: "done"}',
    );
    assert.equal(
      formatCdpRemoteObject({
        type: "object",
        subtype: "array",
        preview: {
          type: "object",
          subtype: "array",
          overflow: true,
          properties: [
            { name: "0", type: "number", value: "1" },
            { name: "1", type: "number", value: "2" },
          ],
        },
      }),
      "[1, 2, …]",
    );
  });

  it("wraps both expressions and multi-statement bodies into evaluable async IIFEs", async () => {
    const exprResult = await eval(buildEvalWrapper("{ a: 1, b: 2 + 3 }"));
    assert.deepEqual(JSON.parse(exprResult), { a: 1, b: 5 });

    const bodyResult = await eval(buildEvalWrapper("const x = 6; const y = 7; return x * y;"));
    assert.equal(bodyResult, "42");

    const asyncBodyResult = await eval(buildEvalWrapper("const v = await Promise.resolve('ok'); return v;"));
    assert.equal(asyncBodyResult, '"ok"');

    const undefinedResult = await eval(buildEvalWrapper("const noop = 1;"));
    assert.equal(undefinedResult, "undefined");
  });
});
