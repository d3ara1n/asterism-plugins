import type { CDPSession, Dialog, Page, Request, Response } from "playwright-core";
import type { z } from "zod";
import {
  inactiveBrowserStatus,
  type BrowserAct,
  type BrowserDown,
  type BrowserNavigate,
  type BrowserRead,
  type BrowserResourceState,
  type BrowserStatus,
  type BrowserUp,
  type BrowserWait,
  type ConsoleEntry,
  type NetworkEntry,
  type Viewport,
  type browserActArgsSchema,
  type browserNavigateArgsSchema,
  type browserReadTargetSchema,
  type browserWaitTargetSchema,
} from "./contract.ts";
import {
  clipText,
  EXTRACT_SNAPSHOT_SCRIPT,
  formatConsoleLogs,
  formatNetworkLogs,
  formatSnapshot,
  REF_STORE_KEY,
  TRANSIENT_REF_ATTR,
  type SnapshotNode,
} from "./snapshot.ts";
import { BrowserError, type BrowserSingleton, type PageLease } from "./singleton.ts";
import { normalizeUrl } from "./url.ts";

const MAX_LOG_ENTRIES = 200;
const SCREENCAST_QUALITY = 92;
const ACK_FALLBACK_MS = 500;

export interface BrowserViewer {
  send(frame: BrowserDown): void;
}

interface ViewerState {
  width: number;
  height: number;
  dpr: number;
  active: boolean;
  updatedAt: number;
}

interface PendingDialogPolicy {
  action: "accept" | "dismiss";
  text?: string;
}

interface ScreencastSpec {
  maxWidth: number;
  maxHeight: number;
}

export class BrowserPageSession {
  private lease: PageLease | null = null;
  private cdp: CDPSession | null = null;
  private startPromise: Promise<void> | null = null;
  private disposed = false;

  private _status: BrowserStatus;
  private dpr = 2;
  private readonly viewers = new Map<BrowserViewer, ViewerState>();
  private screencastSpec: ScreencastSpec | null = null;
  private pendingAckSession: number | null = null;
  private pendingAckTimer: ReturnType<typeof setTimeout> | null = null;

  private logSeq = 0;
  private consoleEntries: ConsoleEntry[] = [];
  private networkEntries: NetworkEntry[] = [];
  private readonly requestStarts = new WeakMap<Request, { id: number; start: number }>();
  private nextDialog: PendingDialogPolicy | null = null;
  private lastActDialog: string | null = null;

  constructor(
    readonly id: string,
    private readonly initialConfig: BrowserResourceState,
    private readonly singleton: BrowserSingleton,
    private readonly isEngineAvailable: () => Promise<boolean>,
    private readonly onAliveChanged: (alive: boolean) => void,
    private readonly logError: (message: string, error?: unknown) => void,
  ) {
    this._status = inactiveBrowserStatus(initialConfig, true);
  }

  get status(): BrowserStatus {
    return this._status;
  }

  get alive(): boolean {
    return this.lease !== null;
  }

  async refreshEngineAvailability(): Promise<void> {
    const available = await this.isEngineAvailable();
    if (this._status.engineAvailable !== available) {
      this.patchStatus({ engineAvailable: available });
    }
  }

  attachViewer(viewer: BrowserViewer): (message: BrowserUp) => void {
    this.viewers.set(viewer, { width: 0, height: 0, dpr: 1, active: false, updatedAt: 0 });
    void this.refreshEngineAvailability().then(() => {
      if (this.viewers.has(viewer)) {
        viewer.send({ type: "status", status: this._status });
        viewer.send({ type: "logs", console: this.consoleEntries, network: this.networkEntries });
      }
    });
    return message => {
      void this.handleViewerMessage(viewer, message).catch(error => {
        this.logError("Browser viewer message failed.", error);
      });
    };
  }

  detachViewer(viewer: BrowserViewer): void {
    this.viewers.delete(viewer);
    void this.syncViewportFromViewers();
  }

  async start(): Promise<BrowserStatus> {
    if (this.disposed) throw new BrowserError("page_removed", "The browser resource is no longer available.");
    if (this.lease && !this.lease.page.isClosed()) return this._status;
    if (this.startPromise) {
      await this.startPromise;
      return this._status;
    }

    const work = this.launchPage();
    this.startPromise = work;
    try {
      await work;
      return this._status;
    } finally {
      if (this.startPromise === work) this.startPromise = null;
    }
  }

  async close(): Promise<void> {
    await this.stopScreencast();
    this.clearPendingAck();
    const cdp = this.cdp;
    const lease = this.lease;
    this.cdp = null;
    this.lease = null;
    if (cdp) {
      try { await cdp.detach(); } catch { /* already detached */ }
    }
    if (lease) {
      await lease.release();
      this.onAliveChanged(false);
    }
    const available = await this.isEngineAvailable();
    this._status = {
      ...this._status,
      state: "inactive",
      error: null,
      canGoBack: false,
      canGoForward: false,
      engineAvailable: available,
    };
    this.broadcastStatus();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.viewers.clear();
    await this.close();
  }

  clearLogs(kind: "console" | "network" | "all"): void {
    if (kind === "console" || kind === "all") this.consoleEntries = [];
    if (kind === "network" || kind === "all") this.networkEntries = [];
    this.syncLogCounts();
    this.broadcastLogs();
  }

  // -------------------------------------------------------------------------
  // Model tool operations
  // -------------------------------------------------------------------------

  async read(
    target: z.infer<typeof browserReadTargetSchema>,
    signal: AbortSignal,
  ): Promise<z.infer<typeof BrowserRead.schema>> {
    signal.throwIfAborted();
    const page = await this.ensurePage(signal);
    const source = target?.source ?? "snapshot";
    const meta = {
      url: page.url(),
      title: await page.title().catch(() => this._status.title),
      viewport: { ...this._status.viewport },
      consoleErrors: this._status.errorCount,
      networkErrors: this._status.networkErrorCount,
      lastDialog: this._status.lastDialog,
    };

    if (source === "console") {
      const formatted = formatConsoleLogs(this.consoleEntries, { onlyErrors: target?.onlyErrors, limit: target?.limit });
      return { source, ...meta, content: formatted.content, truncated: formatted.truncated };
    }
    if (source === "network") {
      const formatted = formatNetworkLogs(this.networkEntries, { onlyErrors: target?.onlyErrors, limit: target?.limit });
      return { source, ...meta, content: formatted.content, truncated: formatted.truncated };
    }
    if (source === "text") {
      const maxChars = target?.limit ? target.limit * 100 : 24_000;
      const rawText = await page.evaluate(() => document.body?.innerText ?? "");
      const formatted = clipText(rawText, maxChars);
      return { source, ...meta, content: formatted.content, truncated: formatted.truncated };
    }

    const maxChars = target?.limit ? target.limit * 100 : 24_000;
    const extracted = await page.evaluate(EXTRACT_SNAPSHOT_SCRIPT) as { nodes: SnapshotNode[]; refCount: number };
    const formatted = formatSnapshot(extracted.nodes, maxChars);
    return {
      source: "snapshot",
      ...meta,
      content: formatted.content,
      truncated: formatted.truncated,
      refCount: extracted.refCount,
    };
  }

  async see(fullPage: boolean, signal: AbortSignal): Promise<{ png: Uint8Array; url: string; title: string; viewport: Viewport; fullPage: boolean }> {
    signal.throwIfAborted();
    const page = await this.ensurePage(signal);
    const buffer = await page.screenshot({ type: "png", fullPage });
    return {
      png: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
      url: page.url(),
      title: await page.title().catch(() => this._status.title),
      viewport: { ...this._status.viewport },
      fullPage,
    };
  }

  async wait(
    target: z.infer<typeof browserWaitTargetSchema>,
    timeoutSeconds: number | undefined,
    signal: AbortSignal,
  ): Promise<z.infer<typeof BrowserWait.schema>> {
    signal.throwIfAborted();
    const page = await this.ensurePage(signal);
    const started = Date.now();
    const timeoutMs = timeoutSeconds !== undefined ? Math.round(timeoutSeconds * 1000) : 30_000;

    let matched = "networkidle";
    await this.withAbort(signal, async () => {
      if (!target || (!target.selector && !target.text && !target.url)) {
        const loadState = target?.loadState ?? "networkidle";
        matched = `loadState:${loadState}`;
        await page.waitForLoadState(loadState, { timeout: timeoutMs });
      } else if (target.selector) {
        const state = target.state ?? "visible";
        matched = `selector:${target.selector} (${state})`;
        await page.locator(target.selector).first().waitFor({ state, timeout: timeoutMs });
      } else if (target.text) {
        const state = target.state ?? "visible";
        matched = `text:${target.text} (${state})`;
        await page.getByText(target.text).first().waitFor({ state, timeout: timeoutMs });
      } else if (target.url) {
        const expected = target.url;
        matched = `url:${expected}`;
        await page.waitForURL(url => url.toString().includes(expected), { timeout: timeoutMs });
      }
    });

    await this.syncPageMetadata(page);
    return {
      url: page.url(),
      title: await page.title().catch(() => this._status.title),
      elapsedMs: Date.now() - started,
      matched,
    };
  }

  async navigate(
    args: z.infer<typeof browserNavigateArgsSchema>,
    signal: AbortSignal,
  ): Promise<z.infer<typeof BrowserNavigate.schema>> {
    signal.throwIfAborted();
    const page = await this.ensurePage(signal);
    if (args.viewport) {
      await this.setViewport(args.viewport);
    }
    const action = args.action ?? (args.url ? "goto" : "reload");
    const waitUntil = args.waitUntil ?? "domcontentloaded";
    let response: Response | null = null;

    this.patchStatus({ state: "navigating", error: null });
    try {
      await this.withAbort(signal, async () => {
        if (action === "goto") {
          if (!args.url) throw new BrowserError("invalid_argument", "Provide args.url for goto navigation.");
          const normalized = normalizeUrl(args.url);
          response = await page.goto(normalized, { waitUntil, timeout: 30_000 });
        } else if (action === "back") {
          response = await page.goBack({ waitUntil, timeout: 15_000 });
        } else if (action === "forward") {
          response = await page.goForward({ waitUntil, timeout: 15_000 });
        } else {
          response = await page.reload({ waitUntil, timeout: 30_000 });
        }
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.patchStatus({ state: "ready", error: message });
      throw error instanceof BrowserError ? error : new BrowserError("navigation_failed", message);
    }

    await this.syncPageMetadata(page);
    this.patchStatus({ state: "ready", error: null });
    return {
      url: this._status.url,
      title: this._status.title,
      status: response ? (response as Response).status() : null,
      viewport: { ...this._status.viewport },
      canGoBack: this._status.canGoBack,
      canGoForward: this._status.canGoForward,
      consoleErrors: this._status.errorCount,
      networkErrors: this._status.networkErrorCount,
    };
  }

  async act(
    args: z.infer<typeof browserActArgsSchema>,
    signal: AbortSignal,
  ): Promise<z.infer<typeof BrowserAct.schema>> {
    signal.throwIfAborted();
    const page = await this.ensurePage(signal);
    const beforeUrl = page.url();
    const beforeConsoleId = this.consoleEntries.at(-1)?.id ?? 0;
    const beforeNetworkId = this.networkEntries.at(-1)?.id ?? 0;
    this.lastActDialog = null;

    if (args.dialog) {
      this.nextDialog = { action: args.dialog, text: args.dialogText };
    }

    try {
      await this.withAbort(signal, async () => {
        if (args.action === "press") {
          const key = args.key;
          if (!key) throw new BrowserError("invalid_argument", "Provide args.key for press.");
          if (args.ref || args.selector) {
            await this.withTargetLocator(page, args.ref, args.selector, loc => loc.press(key, { timeout: 10_000 }));
          } else {
            await page.keyboard.press(key);
          }
          return;
        }

        if (args.action === "scroll") {
          const dx = args.deltaX ?? 0;
          const dy = args.deltaY ?? 500;
          if (args.ref || args.selector) {
            await this.withTargetLocator(page, args.ref, args.selector, async loc => {
              await loc.scrollIntoViewIfNeeded({ timeout: 10_000 });
              const box = await loc.boundingBox();
              if (box) {
                await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
                await page.mouse.wheel(dx, dy);
              }
            });
          } else {
            const x = args.x ?? Math.round(this._status.viewport.width / 2);
            const y = args.y ?? Math.round(this._status.viewport.height / 2);
            await page.mouse.move(x, y);
            await page.mouse.wheel(dx, dy);
          }
          return;
        }

        if (!args.ref && !args.selector && args.x !== undefined && args.y !== undefined) {
          if (args.action === "click") { await page.mouse.click(args.x, args.y); return; }
          if (args.action === "dblclick") { await page.mouse.dblclick(args.x, args.y); return; }
          if (args.action === "hover") { await page.mouse.move(args.x, args.y); return; }
          throw new BrowserError("invalid_argument", `Action ${args.action} requires ref or selector.`);
        }

        if (!args.ref && !args.selector) {
          throw new BrowserError("invalid_argument", `Action ${args.action} requires ref, selector, or coordinates.`);
        }

        await this.withTargetLocator(page, args.ref, args.selector, async loc => {
          switch (args.action) {
            case "click":
              await loc.click({ timeout: 10_000 });
              break;
            case "dblclick":
              await loc.dblclick({ timeout: 10_000 });
              break;
            case "hover":
              await loc.hover({ timeout: 10_000 });
              break;
            case "fill":
              if (args.text === undefined) throw new BrowserError("invalid_argument", "Provide args.text for fill.");
              await loc.fill(args.text, { timeout: 10_000 });
              break;
            case "type":
              if (args.text === undefined) throw new BrowserError("invalid_argument", "Provide args.text for type.");
              await loc.pressSequentially(args.text, { timeout: 10_000 });
              break;
            case "select":
              if (args.value === undefined) throw new BrowserError("invalid_argument", "Provide args.value for select.");
              await loc.selectOption(args.value, { timeout: 10_000 }).catch(() => loc.selectOption({ label: args.value! }, { timeout: 10_000 }));
              break;
            case "check":
              await loc.check({ timeout: 10_000 });
              break;
            case "uncheck":
              await loc.uncheck({ timeout: 10_000 });
              break;
          }
        });
      });

      // Brief settle window so immediate navigations/errors surface in the result.
      await page.waitForTimeout(120).catch(() => {});
    } catch (error) {
      if (error instanceof BrowserError) throw error;
      throw new BrowserError("action_failed", error instanceof Error ? error.message : String(error));
    } finally {
      this.nextDialog = null;
    }

    await this.syncPageMetadata(page);
    const newConsoleErrors = this.consoleEntries
      .filter(entry => entry.id > beforeConsoleId && (entry.level === "error" || entry.level === "pageerror"))
      .slice(-5)
      .map(entry => entry.text);
    const newNetworkErrors = this.networkEntries
      .filter(entry => entry.id > beforeNetworkId && (entry.error !== null || (entry.status !== null && entry.status >= 400)))
      .slice(-5)
      .map(entry => `${entry.method} ${entry.error ?? entry.status} ${entry.url}`);

    return {
      action: args.action,
      url: this._status.url,
      title: this._status.title,
      navigated: this._status.url !== beforeUrl,
      dialog: this.lastActDialog,
      newConsoleErrors,
      newNetworkErrors,
    };
  }

  async evaluate(expression: string, signal: AbortSignal): Promise<{ url: string; value: string; truncated: boolean }> {
    signal.throwIfAborted();
    const page = await this.ensurePage(signal);
    const result = await this.withAbort(signal, async () => {
      return page.evaluate(async (source: string) => {
        const fn = new Function(`return (async () => (${source}))()`);
        const out = await fn();
        if (out === undefined) return "undefined";
        try {
          return JSON.stringify(out, null, 2);
        } catch {
          return String(out);
        }
      }, expression);
    });
    const clipped = clipText(String(result), 16_000);
    return { url: page.url(), value: clipped.content, truncated: clipped.truncated };
  }

  async setViewport(viewport: Viewport, dpr?: number): Promise<void> {
    const clamped: Viewport = {
      width: Math.max(200, Math.min(3840, Math.round(viewport.width))),
      height: Math.max(160, Math.min(2160, Math.round(viewport.height))),
    };
    const nextDpr = dpr !== undefined ? Math.max(1, Math.min(2, dpr)) : this.dpr;
    const sizeChanged = this._status.viewport.width !== clamped.width || this._status.viewport.height !== clamped.height;
    const dprChanged = this.dpr !== nextDpr;
    this.dpr = nextDpr;
    if (sizeChanged) {
      this.patchStatus({ viewport: clamped });
    }
    if (this.lease && !this.lease.page.isClosed()) {
      if (sizeChanged) {
        await this.lease.page.setViewportSize(clamped);
      }
      if (this.cdp && (sizeChanged || dprChanged)) {
        await this.applyDeviceMetrics(clamped, nextDpr);
      }
      await this.syncScreencast(sizeChanged || dprChanged);
    }
  }

  // -------------------------------------------------------------------------
  // Internal lifecycle & CDP streaming
  // -------------------------------------------------------------------------

  private async ensurePage(signal: AbortSignal): Promise<Page> {
    signal.throwIfAborted();
    if (!this.lease || this.lease.page.isClosed()) {
      await this.start();
    }
    if (!this.lease || this.lease.page.isClosed()) {
      throw new BrowserError("page_unavailable", "The browser page could not be started.");
    }
    return this.lease.page;
  }

  private async launchPage(): Promise<void> {
    const activeViewer = this.primaryActiveViewer();
    const initialViewport: Viewport = activeViewer
      ? {
          width: Math.max(200, Math.min(3840, activeViewer.width)),
          height: Math.max(160, Math.min(2160, activeViewer.height)),
        }
      : this._status.viewport;
    this.patchStatus({ state: "starting", error: null, viewport: initialViewport });
    let lease: PageLease;
    try {
      lease = await this.singleton.acquire(this.id, initialViewport, () => {
        this.handleUnexpectedClose();
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const available = await this.isEngineAvailable();
      this.patchStatus({ state: "error", error: message, engineAvailable: available });
      throw error;
    }

    if (this.disposed) {
      await lease.release();
      return;
    }

    this.lease = lease;
    this.onAliveChanged(true);
    const page = lease.page;
    this.bindPageEvents(page);

    try {
      this.cdp = await lease.context.newCDPSession(page);
      this.cdp.on("Page.screencastFrame", payload => {
        this.handleScreencastFrame(payload);
      });
      if (activeViewer) {
        this.dpr = Math.max(1, Math.min(2, activeViewer.dpr));
      }
      await this.applyDeviceMetrics(initialViewport, this.dpr);
    } catch (error) {
      this.logError("Failed to attach CDP session for browser page.", error);
    }

    const targetUrl = this._status.url || this.initialConfig.url;
    if (targetUrl && targetUrl !== "about:blank") {
      this.patchStatus({ state: "navigating", error: null, engineAvailable: true });
      try {
        await page.goto(normalizeUrl(targetUrl), { waitUntil: "domcontentloaded", timeout: 30_000 });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.patchStatus({ state: "ready", error: message, engineAvailable: true });
        await this.syncPageMetadata(page);
        await this.syncScreencast(true);
        return;
      }
    }

    await this.syncPageMetadata(page);
    this.patchStatus({ state: "ready", error: null, engineAvailable: true });
    await this.syncScreencast(true);
  }

  private handleUnexpectedClose(): void {
    this.clearPendingAck();
    this.screencastSpec = null;
    this.cdp = null;
    const wasAlive = this.lease !== null;
    this.lease = null;
    if (wasAlive) this.onAliveChanged(false);
    if (!this.disposed) {
      this.patchStatus({ state: "inactive", canGoBack: false, canGoForward: false });
    }
  }

  private bindPageEvents(page: Page): void {
    page.on("framenavigated", frame => {
      if (frame === page.mainFrame()) {
        void this.syncPageMetadata(page);
      }
    });
    page.on("load", () => {
      void this.syncPageMetadata(page);
      if (this._status.state === "navigating") this.patchStatus({ state: "ready" });
    });
    page.on("close", () => {
      if (this.lease?.page === page) {
        this.handleUnexpectedClose();
      }
    });
    page.on("popup", popup => {
      void this.redirectPopup(page, popup);
    });
    page.on("dialog", dialog => {
      void this.handleDialog(dialog);
    });
    page.on("console", msg => {
      const loc = msg.location();
      const location = loc?.url ? `${loc.url}${loc.lineNumber ? `:${loc.lineNumber}` : ""}` : null;
      this.pushConsole({
        id: ++this.logSeq,
        timestamp: Date.now(),
        level: msg.type(),
        text: msg.text().slice(0, 2000),
        location,
      });
    });
    page.on("pageerror", error => {
      this.pushConsole({
        id: ++this.logSeq,
        timestamp: Date.now(),
        level: "pageerror",
        text: (error.stack || error.message || String(error)).slice(0, 2000),
        location: null,
      });
    });
    page.on("request", request => {
      const id = ++this.logSeq;
      this.requestStarts.set(request, { id, start: Date.now() });
      this.pushNetwork({
        id,
        timestamp: Date.now(),
        method: request.method(),
        url: request.url().slice(0, 2000),
        resourceType: request.resourceType(),
        status: null,
        ok: null,
        error: null,
        durationMs: null,
      });
    });
    page.on("response", response => {
      const info = this.requestStarts.get(response.request());
      if (!info) return;
      this.updateNetwork(info.id, entry => ({
        ...entry,
        status: response.status(),
        ok: response.ok(),
        durationMs: Date.now() - info.start,
      }));
    });
    page.on("requestfailed", request => {
      const info = this.requestStarts.get(request);
      if (!info) return;
      this.updateNetwork(info.id, entry => ({
        ...entry,
        ok: false,
        error: request.failure()?.errorText ?? "failed",
        durationMs: Date.now() - info.start,
      }));
    });
  }

  private async redirectPopup(mainPage: Page, popup: Page): Promise<void> {
    try {
      let targetUrl = popup.url();
      if (!targetUrl || targetUrl === "about:blank") {
        await popup.waitForEvent("framenavigated", { timeout: 1000 }).catch(() => {});
        targetUrl = popup.url();
      }
      await popup.close({ runBeforeUnload: false }).catch(() => {});
      if (targetUrl && targetUrl !== "about:blank" && !mainPage.isClosed()) {
        await mainPage.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
        await this.syncPageMetadata(mainPage);
      }
    } catch {
      /* Ignore popup redirect errors. */
    }
  }

  private async handleDialog(dialog: Dialog): Promise<void> {
    const label = `[${dialog.type()}] ${dialog.message()}`;
    this.lastActDialog = label;
    this.patchStatus({ lastDialog: label });
    const policy = this.nextDialog;
    this.nextDialog = null;
    try {
      if (policy?.action === "accept") await dialog.accept(policy.text);
      else await dialog.dismiss();
    } catch {
      /* Dialog may already be closed. */
    }
  }

  private async handleViewerMessage(viewer: BrowserViewer, message: BrowserUp): Promise<void> {
    switch (message.type) {
      case "refresh":
        viewer.send({ type: "status", status: this._status });
        viewer.send({ type: "logs", console: this.consoleEntries, network: this.networkEntries });
        if (this.cdp && this.lease && !this.lease.page.isClosed()) {
          await this.syncScreencast(true);
        }
        return;
      case "viewer": {
        this.viewers.set(viewer, {
          width: Math.max(0, Math.round(message.width)),
          height: Math.max(0, Math.round(message.height)),
          dpr: Math.max(1, Math.min(2, message.dpr || 1)),
          active: message.active,
          updatedAt: Date.now(),
        });
        await this.syncViewportFromViewers();
        return;
      }
      case "ack":
        if (this.pendingAckSession === message.sessionId) {
          this.sendCdpAck(message.sessionId);
        }
        return;
      case "viewport":
        await this.setViewport({ width: message.width, height: message.height });
        return;
      case "navigate": {
        const normalized = normalizeUrl(message.url);
        this.patchStatus({ url: normalized, error: null });
        if (!this.lease || this.lease.page.isClosed()) {
          await this.start();
        } else {
          this.patchStatus({ state: "navigating", error: null });
          try {
            await this.lease.page.goto(normalized, { waitUntil: "domcontentloaded", timeout: 30_000 });
          } catch (error) {
            this.patchStatus({ state: "ready", error: error instanceof Error ? error.message : String(error) });
          }
          await this.syncPageMetadata(this.lease.page);
          this.patchStatus({ state: "ready" });
        }
        return;
      }
      case "nav": {
        if (!this.lease || this.lease.page.isClosed()) return;
        const page = this.lease.page;
        if (message.action === "stop") {
          await this.cdp?.send("Page.stopLoading").catch(() => {});
          this.patchStatus({ state: "ready" });
          return;
        }
        this.patchStatus({ state: "navigating", error: null });
        try {
          if (message.action === "back") await page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 });
          else if (message.action === "forward") await page.goForward({ waitUntil: "domcontentloaded", timeout: 15_000 });
          else await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
        } catch (error) {
          this.patchStatus({ error: error instanceof Error ? error.message : String(error) });
        }
        await this.syncPageMetadata(page);
        this.patchStatus({ state: "ready" });
        return;
      }
      case "mouse": {
        if (!this.cdp || !this.lease || this.lease.page.isClosed()) return;
        const type =
          message.action === "move"
            ? "mouseMoved"
            : message.action === "down"
              ? "mousePressed"
              : message.action === "up"
                ? "mouseReleased"
                : "mouseWheel";
        await this.cdp.send("Input.dispatchMouseEvent", {
          type,
          x: message.x,
          y: message.y,
          button: message.button ?? "none",
          buttons: message.buttons ?? 0,
          clickCount: message.clickCount ?? 1,
          deltaX: message.deltaX ?? 0,
          deltaY: message.deltaY ?? 0,
          modifiers: message.modifiers ?? 0,
        }).catch(() => {});
        return;
      }
      case "key": {
        if (!this.cdp || !this.lease || this.lease.page.isClosed()) return;
        if (message.action === "insert") {
          if (message.text) {
            await this.cdp.send("Input.insertText", { text: message.text }).catch(() => {});
          }
          return;
        }
        const type = message.action === "down" ? "keyDown" : "keyUp";
        await this.cdp.send("Input.dispatchKeyEvent", {
          type,
          key: message.key,
          code: message.code,
          text: message.action === "down" ? message.text : undefined,
          unmodifiedText: message.action === "down" ? message.text : undefined,
          windowsVirtualKeyCode: message.keyCode,
          nativeVirtualKeyCode: message.keyCode,
          modifiers: message.modifiers ?? 0,
        }).catch(() => {});
        return;
      }
    }
  }

  private primaryActiveViewer(): ViewerState | null {
    let chosen: ViewerState | null = null;
    for (const viewer of this.viewers.values()) {
      if (!viewer.active || viewer.width <= 0 || viewer.height <= 0) continue;
      if (!chosen) {
        chosen = viewer;
        continue;
      }
      // Prefer larger surface (e.g. Detail Island over canvas card), breaking ties by most recent interaction/resize.
      const area = viewer.width * viewer.height;
      const chosenArea = chosen.width * chosen.height;
      if (area > chosenArea || (area === chosenArea && viewer.updatedAt > chosen.updatedAt)) {
        chosen = viewer;
      }
    }
    return chosen;
  }

  private async applyDeviceMetrics(viewport: Viewport, dpr: number): Promise<void> {
    if (!this.cdp) return;
    await this.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: dpr,
      mobile: false,
    }).catch(() => {});
  }

  private async syncViewportFromViewers(): Promise<void> {
    const primary = this.primaryActiveViewer();
    if (primary) {
      await this.setViewport({ width: primary.width, height: primary.height }, primary.dpr);
    } else {
      await this.syncScreencast();
    }
  }

  private computeScreencastSpec(): ScreencastSpec | null {
    const primary = this.primaryActiveViewer();
    if (!primary) return null;
    const dpr = Math.max(1, Math.min(2, primary.dpr));
    return {
      maxWidth: Math.max(200, Math.min(4096, Math.round(this._status.viewport.width * dpr))),
      maxHeight: Math.max(160, Math.min(4096, Math.round(this._status.viewport.height * dpr))),
    };
  }

  private async syncScreencast(forceRestart = false): Promise<void> {
    if (!this.cdp || !this.lease || this.lease.page.isClosed()) {
      this.screencastSpec = null;
      return;
    }
    const desired = this.computeScreencastSpec();
    if (!desired) {
      await this.stopScreencast();
      return;
    }
    if (
      !forceRestart &&
      this.screencastSpec &&
      this.screencastSpec.maxWidth === desired.maxWidth &&
      this.screencastSpec.maxHeight === desired.maxHeight
    ) {
      return;
    }
    this.screencastSpec = desired;
    this.clearPendingAck();
    try {
      await this.cdp.send("Page.stopScreencast").catch(() => {});
      await this.cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: SCREENCAST_QUALITY,
        maxWidth: desired.maxWidth,
        maxHeight: desired.maxHeight,
        everyNthFrame: 1,
      });
    } catch {
      this.screencastSpec = null;
    }
  }

  private async stopScreencast(): Promise<void> {
    if (!this.screencastSpec) return;
    this.screencastSpec = null;
    this.clearPendingAck();
    if (this.cdp) {
      await this.cdp.send("Page.stopScreencast").catch(() => {});
    }
  }

  private handleScreencastFrame(payload: { data: string; sessionId: number; metadata?: { deviceWidth?: number; deviceHeight?: number } }): void {
    const activeViewers = [...this.viewers.entries()].filter(([, state]) => state.active);
    if (activeViewers.length === 0) {
      this.sendCdpAck(payload.sessionId);
      return;
    }
    const buf = Buffer.from(payload.data, "base64");
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const width = payload.metadata?.deviceWidth || this._status.viewport.width;
    const height = payload.metadata?.deviceHeight || this._status.viewport.height;

    this.clearPendingAck();
    this.pendingAckSession = payload.sessionId;
    this.pendingAckTimer = setTimeout(() => {
      if (this.pendingAckSession === payload.sessionId) {
        this.sendCdpAck(payload.sessionId);
      }
    }, ACK_FALLBACK_MS);

    for (const [viewer] of activeViewers) {
      try {
        viewer.send({ type: "frame", data: bytes, width, height, sessionId: payload.sessionId });
      } catch {
        /* Viewer channel closed. */
      }
    }
  }

  private sendCdpAck(sessionId: number): void {
    this.clearPendingAck();
    void this.cdp?.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  }

  private clearPendingAck(): void {
    this.pendingAckSession = null;
    if (this.pendingAckTimer) {
      clearTimeout(this.pendingAckTimer);
      this.pendingAckTimer = null;
    }
  }

  private async syncPageMetadata(page: Page): Promise<void> {
    if (page.isClosed()) return;
    const url = page.url();
    const title = await page.title().catch(() => this._status.title);
    let canGoBack = false;
    let canGoForward = false;
    if (this.cdp) {
      const history = await this.cdp.send("Page.getNavigationHistory").catch(() => null);
      if (history) {
        canGoBack = history.currentIndex > 0;
        canGoForward = history.currentIndex < history.entries.length - 1;
      }
    }
    this.patchStatus({ url, title, canGoBack, canGoForward });
  }

  private async withTargetLocator<T>(
    page: Page,
    ref: string | undefined,
    selector: string | undefined,
    run: (locator: ReturnType<Page["locator"]>) => Promise<T>,
  ): Promise<T> {
    if (ref) {
      const token = `${ref}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const found = await page.evaluate(
        ({ storeKey, attr, targetRef, value }: { storeKey: string; attr: string; targetRef: string; value: string }) => {
          const map = (globalThis as Record<string, unknown>)[storeKey];
          if (!(map instanceof Map)) return false;
          const weak = map.get(targetRef) as WeakRef<Element> | undefined;
          const el = weak?.deref();
          if (!el || !el.isConnected) return false;
          el.setAttribute(attr, value);
          return true;
        },
        { storeKey: REF_STORE_KEY, attr: TRANSIENT_REF_ATTR, targetRef: ref, value: token },
      );
      if (!found) {
        throw new BrowserError("stale_ref", `Element ref "${ref}" is not available or detached. Call read to obtain fresh refs.`);
      }
      try {
        return await run(page.locator(`[${TRANSIENT_REF_ATTR}="${token}"]`).first());
      } finally {
        await page.evaluate(
          ({ attr, value }: { attr: string; value: string }) => {
            document.querySelector(`[${attr}="${value}"]`)?.removeAttribute(attr);
          },
          { attr: TRANSIENT_REF_ATTR, value: token },
        ).catch(() => {});
      }
    }
    return run(page.locator(selector!).first());
  }

  private async withAbort<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(new BrowserError("cancelled", "The browser operation was cancelled."));
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  private pushConsole(entry: ConsoleEntry): void {
    this.consoleEntries.push(entry);
    if (this.consoleEntries.length > MAX_LOG_ENTRIES) {
      this.consoleEntries = this.consoleEntries.slice(-MAX_LOG_ENTRIES);
    }
    this.syncLogCounts();
    this.broadcastLogs();
  }

  private pushNetwork(entry: NetworkEntry): void {
    this.networkEntries.push(entry);
    if (this.networkEntries.length > MAX_LOG_ENTRIES) {
      this.networkEntries = this.networkEntries.slice(-MAX_LOG_ENTRIES);
    }
    this.syncLogCounts();
    this.broadcastLogs();
  }

  private updateNetwork(id: number, updater: (entry: NetworkEntry) => NetworkEntry): void {
    const idx = this.networkEntries.findIndex(item => item.id === id);
    if (idx === -1) return;
    this.networkEntries[idx] = updater(this.networkEntries[idx]!);
    this.syncLogCounts();
    this.broadcastLogs();
  }

  private syncLogCounts(): void {
    const errorCount = this.consoleEntries.filter(e => e.level === "error" || e.level === "pageerror").length;
    const networkErrorCount = this.networkEntries.filter(e => e.error !== null || (e.status !== null && e.status >= 400)).length;
    this.patchStatus({
      consoleCount: this.consoleEntries.length,
      errorCount,
      networkCount: this.networkEntries.length,
      networkErrorCount,
    });
  }

  private patchStatus(patch: Partial<BrowserStatus>): void {
    this._status = { ...this._status, ...patch };
    this.broadcastStatus();
  }

  private broadcastStatus(): void {
    for (const viewer of this.viewers.keys()) {
      try { viewer.send({ type: "status", status: this._status }); } catch { /* closed */ }
    }
  }

  private broadcastLogs(): void {
    for (const viewer of this.viewers.keys()) {
      try { viewer.send({ type: "logs", console: this.consoleEntries, network: this.networkEntries }); } catch { /* closed */ }
    }
  }
}
