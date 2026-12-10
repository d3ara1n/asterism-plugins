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
import { PREFERRED_VIDEO_CODECS, type ImeAnchor, type VideoChunkPacket, type VideoCodecId } from "./driver.ts";
import { CURSOR_BINDING, IME_BINDING, PAGE_INTERACTION_SCRIPT } from "./page-interaction.ts";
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
import { alignEven } from "./video-bridge.ts";

const MAX_LOG_ENTRIES = 200;
const SCREENCAST_CRISP_QUALITY = 90;
const SCREENCAST_MOTION_QUALITY = 72;
const MOTION_FRAME_THRESHOLD_MS = 140;
const CRISP_SETTLE_DELAY_MS = 260;
const MAX_GOP_CACHE_FRAMES = 90;

export interface BrowserViewer {
  send(frame: BrowserDown): void;
}

interface ViewerState {
  width: number;
  height: number;
  dpr: number;
  active: boolean;
  codecs: readonly string[];
  updatedAt: number;
}

interface PendingDialogPolicy {
  action: "accept" | "dismiss";
  text?: string;
}

interface ScreencastSpec {
  maxWidth: number;
  maxHeight: number;
  quality: number;
}

interface VideoStreamSpec {
  tabId: number;
  codedWidth: number;
  codedHeight: number;
  logicalWidth: number;
  logicalHeight: number;
  codec: VideoCodecId;
}

export class BrowserPageSession {
  private lease: PageLease | null = null;
  private cdp: CDPSession | null = null;
  private startPromise: Promise<void> | null = null;
  private disposed = false;

  private _status: BrowserStatus;
  private dpr = 2;
  private readonly viewers = new Map<BrowserViewer, ViewerState>();

  // Streaming state: Tier 2 (hardware WebCodecs) with seamless Tier 1 (pipelined adaptive Screencast) fallback.
  private videoSpec: VideoStreamSpec | null = null;
  private videoUnsub: (() => void) | null = null;
  private videoFailed = false;
  private gopCache: VideoChunkPacket[] = [];

  private screencastSpec: ScreencastSpec | null = null;
  private lastScreencastFrameAt = 0;
  private rapidFrameStreak = 0;
  private crispSettleTimer: ReturnType<typeof setTimeout> | null = null;

  private lastCursor = "default";
  private lastIme: ImeAnchor = { active: false, x: 0, y: 0, width: 0, height: 0 };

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
    this.viewers.set(viewer, { width: 0, height: 0, dpr: 1, active: false, codecs: [], updatedAt: 0 });
    void this.refreshEngineAvailability().then(() => {
      if (this.viewers.has(viewer)) {
        viewer.send({ type: "status", status: this._status });
        viewer.send({ type: "logs", console: this.consoleEntries, network: this.networkEntries });
        viewer.send({ type: "cursor", cursor: this.lastCursor });
        viewer.send({ type: "ime", ...this.lastIme });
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
    await this.stopAllStreams();
    const cdp = this.cdp;
    const lease = this.lease;
    this.cdp = null;
    this.lease = null;
    this.videoFailed = false;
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
      await this.syncStream(sizeChanged || dprChanged);
    }
  }

  // -------------------------------------------------------------------------
  // Internal lifecycle, CDP bindings & dual-tier streaming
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
    this.videoFailed = false;
    this.onAliveChanged(true);
    const page = lease.page;
    this.bindPageEvents(page);

    try {
      this.cdp = await lease.context.newCDPSession(page);
      this.cdp.on("Page.screencastFrame", payload => {
        this.handleScreencastFrame(payload);
      });
      await this.cdp.send("Runtime.enable").catch(() => {});
      await this.cdp.send("Runtime.addBinding", { name: CURSOR_BINDING }).catch(() => {});
      await this.cdp.send("Runtime.addBinding", { name: IME_BINDING }).catch(() => {});
      this.cdp.on("Runtime.bindingCalled", payload => {
        this.handleRuntimeBinding(payload.name, payload.payload);
      });
      if (activeViewer) {
        this.dpr = Math.max(1, Math.min(2, activeViewer.dpr));
      }
      await this.applyDeviceMetrics(initialViewport, this.dpr);
      await page.evaluate(PAGE_INTERACTION_SCRIPT).catch(() => {});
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
        await this.syncStream(true);
        return;
      }
    }

    await this.syncPageMetadata(page);
    this.patchStatus({ state: "ready", error: null, engineAvailable: true });
    await this.syncStream(true);
  }

  private handleRuntimeBinding(name: string, payload: string): void {
    if (name === CURSOR_BINDING) {
      const next = payload || "default";
      if (next === this.lastCursor) return;
      this.lastCursor = next;
      for (const viewer of this.viewers.keys()) {
        try { viewer.send({ type: "cursor", cursor: next }); } catch { /* closed */ }
      }
      return;
    }
    if (name === IME_BINDING) {
      try {
        const parsed = JSON.parse(payload) as ImeAnchor;
        this.lastIme = {
          active: !!parsed.active,
          x: Math.max(0, Math.round(parsed.x || 0)),
          y: Math.max(0, Math.round(parsed.y || 0)),
          width: Math.max(0, Math.round(parsed.width || 0)),
          height: Math.max(0, Math.round(parsed.height || 0)),
        };
        for (const viewer of this.viewers.keys()) {
          try { viewer.send({ type: "ime", ...this.lastIme }); } catch { /* closed */ }
        }
      } catch {
        /* Ignore malformed IME JSON. */
      }
    }
  }

  private handleUnexpectedClose(): void {
    this.clearCrispTimer();
    this.videoUnsub?.();
    this.videoUnsub = null;
    this.videoSpec = null;
    this.gopCache = [];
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
        viewer.send({ type: "cursor", cursor: this.lastCursor });
        viewer.send({ type: "ime", ...this.lastIme });
        if (this.lease && !this.lease.page.isClosed()) {
          if (this.videoSpec) {
            this.replayGopToViewer(viewer);
            await this.lease.videoBridge?.requestKeyFrame(this.videoSpec.tabId);
          } else {
            await this.syncStream(true);
          }
        }
        return;
      case "viewer": {
        const prev = this.viewers.get(viewer);
        const becameActive = message.active && (!prev || !prev.active);
        this.viewers.set(viewer, {
          width: Math.max(0, Math.round(message.width)),
          height: Math.max(0, Math.round(message.height)),
          dpr: Math.max(1, Math.min(2, message.dpr || 1)),
          active: message.active,
          codecs: message.codecs ?? prev?.codecs ?? [],
          updatedAt: Date.now(),
        });
        await this.syncViewportFromViewers();
        if (becameActive && this.videoSpec) {
          this.replayGopToViewer(viewer);
          await this.lease?.videoBridge?.requestKeyFrame(this.videoSpec.tabId);
        }
        return;
      }
      case "ack":
        // Pipelined screencast ACKs immediately on dispatch; keep handler as a safe no-op for older clients.
        return;
      case "keyframe":
        if (this.videoSpec) {
          await this.lease?.videoBridge?.requestKeyFrame(this.videoSpec.tabId);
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
          ...(message.action === "down" && message.commands?.length ? { commands: [...message.commands] } : {}),
        }).catch(() => {});
        return;
      }
      case "clipboard": {
        if (!this.lease || this.lease.page.isClosed()) return;
        const text = await this.performClipboardAction(this.lease.page, message.action);
        if (text) {
          try { viewer.send({ type: "clipboard", text }); } catch { /* closed */ }
        }
        return;
      }
    }
  }

  private async performClipboardAction(page: Page, action: "copy" | "cut"): Promise<string> {
    try {
      const selected = await page.evaluate((isCut: boolean) => {
        const el = document.activeElement;
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          const start = el.selectionStart ?? 0;
          const end = el.selectionEnd ?? 0;
          if (end > start) {
            const text = el.value.slice(start, end);
            if (isCut && !el.disabled && !el.readOnly) {
              el.setRangeText("", start, end, "start");
              el.dispatchEvent(new Event("input", { bubbles: true }));
            }
            return text;
          }
        }
        const sel = window.getSelection();
        const text = sel ? sel.toString() : "";
        if (isCut && text) {
          try { document.execCommand("cut"); } catch { /* ignore */ }
        } else if (text) {
          try { document.execCommand("copy"); } catch { /* ignore */ }
        }
        return text;
      }, action === "cut");
      return typeof selected === "string" ? selected : "";
    } catch {
      return "";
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

  private negotiateVideoCodec(): VideoCodecId | null {
    if (this.videoFailed || !this.lease?.videoBridge?.available || this.lease.tabId === null) {
      return null;
    }
    const active = [...this.viewers.values()].filter(v => v.active && v.width > 0 && v.height > 0);
    if (active.length === 0) return null;
    const backendCodecs = this.lease.videoBridge.supportedCodecs;
    for (const codec of PREFERRED_VIDEO_CODECS) {
      if (!backendCodecs.includes(codec)) continue;
      if (active.every(v => v.codecs.includes(codec))) {
        return codec;
      }
    }
    return null;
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
      await this.syncStream();
    }
  }

  private async syncStream(forceRestart = false): Promise<void> {
    if (!this.lease || this.lease.page.isClosed()) {
      await this.stopAllStreams();
      return;
    }
    const primary = this.primaryActiveViewer();
    if (!primary) {
      await this.stopAllStreams();
      return;
    }

    const codec = this.negotiateVideoCodec();
    if (codec && this.lease.tabId !== null && this.lease.videoBridge) {
      const dpr = Math.max(1, Math.min(2, primary.dpr));
      const desired: VideoStreamSpec = {
        tabId: this.lease.tabId,
        codedWidth: alignEven(this._status.viewport.width * dpr, 200, 3840),
        codedHeight: alignEven(this._status.viewport.height * dpr, 160, 2160),
        logicalWidth: this._status.viewport.width,
        logicalHeight: this._status.viewport.height,
        codec,
      };
      if (
        !forceRestart &&
        this.videoSpec &&
        this.videoSpec.tabId === desired.tabId &&
        this.videoSpec.codedWidth === desired.codedWidth &&
        this.videoSpec.codedHeight === desired.codedHeight &&
        this.videoSpec.codec === desired.codec
      ) {
        return;
      }

      await this.stopScreencast();
      this.gopCache = [];
      if (!this.videoUnsub) {
        this.videoUnsub = this.lease.videoBridge.subscribeTab(
          desired.tabId,
          packet => this.handleVideoPacket(packet),
          message => {
            this.logError(`Hardware video stream failed (${message}); falling back to screencast.`);
            this.videoFailed = true;
            void this.stopVideoStream().then(() => this.syncStream(true));
          },
        );
      }

      const ok = await this.lease.videoBridge.startCapture(
        desired.tabId,
        desired.codedWidth,
        desired.codedHeight,
        desired.logicalWidth,
        desired.logicalHeight,
        desired.codec,
      );
      if (ok) {
        this.videoSpec = desired;
        return;
      }
      // Fall back seamlessly to pipelined CDP Screencast if hardware capture failed.
      this.videoFailed = true;
      await this.stopVideoStream();
    } else {
      await this.stopVideoStream();
    }

    await this.syncScreencast(forceRestart, SCREENCAST_CRISP_QUALITY);
  }

  private handleVideoPacket(packet: VideoChunkPacket): void {
    if (packet.key) {
      this.gopCache = [packet];
    } else if (this.gopCache.length > 0 && this.gopCache.length < MAX_GOP_CACHE_FRAMES) {
      this.gopCache.push(packet);
    }

    const activeViewers = [...this.viewers.entries()].filter(([, state]) => state.active);
    if (activeViewers.length === 0) return;
    const msg: BrowserDown = {
      type: "video",
      codec: packet.codec,
      key: packet.key,
      data: packet.data,
      codedWidth: packet.codedWidth,
      codedHeight: packet.codedHeight,
      width: packet.width,
      height: packet.height,
      timestamp: packet.timestamp,
    };
    for (const [viewer] of activeViewers) {
      try { viewer.send(msg); } catch { /* closed */ }
    }
  }

  private replayGopToViewer(viewer: BrowserViewer): void {
    for (const packet of this.gopCache) {
      try {
        viewer.send({
          type: "video",
          codec: packet.codec,
          key: packet.key,
          data: packet.data,
          codedWidth: packet.codedWidth,
          codedHeight: packet.codedHeight,
          width: packet.width,
          height: packet.height,
          timestamp: packet.timestamp,
        });
      } catch {
        break;
      }
    }
  }

  private async stopVideoStream(): Promise<void> {
    const spec = this.videoSpec;
    this.videoSpec = null;
    this.gopCache = [];
    this.videoUnsub?.();
    this.videoUnsub = null;
    if (spec && this.lease?.videoBridge) {
      await this.lease.videoBridge.stopCapture(spec.tabId).catch(() => {});
    }
  }

  private computeScreencastSpec(quality: number): ScreencastSpec | null {
    const primary = this.primaryActiveViewer();
    if (!primary) return null;
    const dpr = Math.max(1, Math.min(2, primary.dpr));
    return {
      maxWidth: Math.max(200, Math.min(4096, Math.round(this._status.viewport.width * dpr))),
      maxHeight: Math.max(160, Math.min(4096, Math.round(this._status.viewport.height * dpr))),
      quality,
    };
  }

  private async syncScreencast(forceRestart = false, quality = SCREENCAST_CRISP_QUALITY): Promise<void> {
    if (!this.cdp || !this.lease || this.lease.page.isClosed()) {
      this.screencastSpec = null;
      return;
    }
    const desired = this.computeScreencastSpec(quality);
    if (!desired) {
      await this.stopScreencast();
      return;
    }
    if (
      !forceRestart &&
      this.screencastSpec &&
      this.screencastSpec.maxWidth === desired.maxWidth &&
      this.screencastSpec.maxHeight === desired.maxHeight &&
      this.screencastSpec.quality === desired.quality
    ) {
      return;
    }
    this.screencastSpec = desired;
    try {
      await this.cdp.send("Page.stopScreencast").catch(() => {});
      await this.cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: desired.quality,
        maxWidth: desired.maxWidth,
        maxHeight: desired.maxHeight,
        everyNthFrame: 1,
      });
    } catch {
      this.screencastSpec = null;
    }
  }

  private async stopScreencast(): Promise<void> {
    this.clearCrispTimer();
    this.rapidFrameStreak = 0;
    if (!this.screencastSpec) return;
    this.screencastSpec = null;
    if (this.cdp) {
      await this.cdp.send("Page.stopScreencast").catch(() => {});
    }
  }

  private async stopAllStreams(): Promise<void> {
    await Promise.all([this.stopVideoStream(), this.stopScreencast()]);
  }

  private handleScreencastFrame(payload: { data: string; sessionId: number; metadata?: { deviceWidth?: number; deviceHeight?: number } }): void {
    // Pipelined ACK: acknowledge immediately so Chromium can encode the next frame while the renderer decodes this one.
    void this.cdp?.send("Page.screencastFrameAck", { sessionId: payload.sessionId }).catch(() => {});

    const activeViewers = [...this.viewers.entries()].filter(([, state]) => state.active);
    if (activeViewers.length === 0) return;

    const buf = Buffer.from(payload.data, "base64");
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const width = payload.metadata?.deviceWidth || this._status.viewport.width;
    const height = payload.metadata?.deviceHeight || this._status.viewport.height;

    for (const [viewer] of activeViewers) {
      try {
        viewer.send({ type: "frame", data: bytes, width, height, sessionId: payload.sessionId });
      } catch {
        /* Viewer channel closed. */
      }
    }

    // Adaptive motion/crisp quality: lower JPEG quality during sustained motion, then snap a crisp frame on settle.
    const now = Date.now();
    const delta = now - this.lastScreencastFrameAt;
    this.lastScreencastFrameAt = now;
    if (delta < MOTION_FRAME_THRESHOLD_MS) {
      this.rapidFrameStreak++;
      if (this.rapidFrameStreak >= 4 && this.screencastSpec && this.screencastSpec.quality > SCREENCAST_MOTION_QUALITY) {
        void this.syncScreencast(false, SCREENCAST_MOTION_QUALITY);
      }
      this.scheduleCrispSettle();
    } else {
      this.rapidFrameStreak = 0;
    }
  }

  private scheduleCrispSettle(): void {
    this.clearCrispTimer();
    this.crispSettleTimer = setTimeout(() => {
      this.crispSettleTimer = null;
      this.rapidFrameStreak = 0;
      if (this.screencastSpec && this.screencastSpec.quality !== SCREENCAST_CRISP_QUALITY) {
        void this.syncScreencast(false, SCREENCAST_CRISP_QUALITY);
      }
    }, CRISP_SETTLE_DELAY_MS);
  }

  private clearCrispTimer(): void {
    if (this.crispSettleTimer) {
      clearTimeout(this.crispSettleTimer);
      this.crispSettleTimer = null;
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
