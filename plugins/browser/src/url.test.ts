import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defaultTitleForUrl, formatBytes, normalizeUrl, parseInstallProgress } from "./url.ts";

describe("normalizeUrl", () => {
  it("defaults loopback hosts to http and remote hosts to https", () => {
    assert.equal(normalizeUrl("localhost:3000"), "http://localhost:3000/");
    assert.equal(normalizeUrl("127.0.0.1:5173/app"), "http://127.0.0.1:5173/app");
    assert.equal(normalizeUrl("example.com/docs"), "https://example.com/docs");
  });

  it("preserves explicit allowed schemes and blank input", () => {
    assert.equal(normalizeUrl(""), "about:blank");
    assert.equal(normalizeUrl("about:blank"), "about:blank");
    assert.equal(normalizeUrl("http://example.com"), "http://example.com/");
    assert.equal(normalizeUrl("https://example.com/a?b=1"), "https://example.com/a?b=1");
  });

  it("rejects unsupported schemes", () => {
    assert.throws(() => normalizeUrl("javascript:alert(1)"), /Unsupported URL scheme/);
    assert.throws(() => normalizeUrl("chrome://settings"), /Unsupported URL scheme/);
  });
});

describe("defaultTitleForUrl", () => {
  it("extracts host for http(s) URLs and falls back to Browser", () => {
    assert.equal(defaultTitleForUrl("http://localhost:3000/login"), "localhost:3000");
    assert.equal(defaultTitleForUrl("https://asterism.dearain.dev/"), "asterism.dearain.dev");
    assert.equal(defaultTitleForUrl("about:blank"), "Browser");
  });
});

describe("formatBytes and parseInstallProgress", () => {
  it("formats byte magnitudes cleanly", () => {
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(1536), "1.5 KB");
    assert.equal(formatBytes(180 * 1024 * 1024), "180.0 MB");
  });

  it("extracts percentages from installer lines", () => {
    assert.equal(parseInstallProgress("|█████     | 42% of 160.3 MiB"), 0.42);
    assert.equal(parseInstallProgress("Downloading Chromium 100%"), 1);
    assert.equal(parseInstallProgress("Extracting archive..."), null);
  });
});
