import type { WebSurface, WebSurfaceEvent, WebSurfaceServices } from "@asterism-app/sdk/runtime";
import type { CDPSession, Dialog, Page, Request, Response } from "playwright-core";
import type { z } from "zod";
import {
  inactiveBrowserStatus,
  VIEWPORT_PRESETS,
  type BrowserAct,
  type BrowserDown,
  type BrowserNavigate,
  type BrowserRead,
  type BrowserResourceState,
  type BrowserStatus,
  type BrowserUp,
  type BrowserViewportConfig,
  type BrowserWait,
  type ColorScheme,
  type ConsoleEntry,
  type NetworkDetail,
  type NetworkEntry,
  type Viewport,
  type ViewportMode,
  type browserActArgsSchema,
  type browserNavigateArgsSchema,
  type browserReadTargetSchema,
  type browserSeeTargetSchema,
  type browserWaitTargetSchema,
} from "./contract.ts";
import { PREFERRED_VIDEO_CODECS, type ImeAnchor, type VideoChunkPacket, type VideoCodecId } from "./driver.ts";
import {
  actOnSurface,
  evalOnSurface,
  evalUserScriptOnSurface,
  screenshotElementOnSurface,
  waitOnSurface,
  type NetworkIdleSnapshot,
} from "./host-surface.ts";
import { CURSOR_BINDING, IME_BINDING, PAGE_INTERACTION_SCRIPT } from "./page-interaction.ts";
import {
  buildDomInspectScript,
  buildEvalWrapper,
  buildExtractSnapshotScript,
  buildExtractTextScript,
  clipText,
  formatCdpRemoteObject,
  formatConsoleLogs,
  formatDomInspect,
  formatNetworkDetail,
  formatNetworkLogs,
  formatSnapshot,
  REF_STORE_KEY,
  TRANSIENT_REF_ATTR,
  type CdpRemoteObject,
  type DomInspectData,
  type SnapshotNode,
} from "./snapshot.ts";
import { BrowserError, type BrowserSingleton, type PageLease } from "./singleton.ts";
import { normalizeUrl } from "./url.ts";
import { alignEven } from "./video-bridge.ts";

const MAX_LOG_ENTRIES = 200;
const MAX_REQUEST_BODY_CHARS = 32_000;
const MAX_RESPONSE_BODY_CHARS = 64_000;
const NETWORK_IDLE_QUIET_MS = 500;
const SCREENCAST_CRISP_QUALITY = 90;
const SCREENCAST_MOTION_QUALITY = 72;
const MOTION_FRAME_THRESHOLD_MS = 140;
const CRISP_SETTLE_DELAY_MS = 260;
const MAX_GOP_CACHE_FRAMES = 90;

const TEXT_MIME_RE = /^(text\/|application\/(json|javascript|ecmascript|xml|xhtml\+xml|x-www-form-urlencoded|graphql|ld\+json)|.*\+json|.*\+xml)/i;

export interface BrowserViewer {
  send(frame: BrowserDown): void;
}

interface ViewerState {
  width: number;
  height: number;
  dpr: number;
  active: boolean;
  codecs: readonly string[];
  liveSurface: boolean;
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

interface InternalNetworkDetail {
  cdpRequestId?: string;
  statusText: string | null;
  mimeType: string | null;
  requestHeaders: Record<string, string>;
  requestBody: string | null;
  responseHeaders: Record<string, string>;
  responseBody: string | null;
  bodyTruncated: boolean;
  bodyFetched: boolean;
}

interface NetworkWaiter {
  predicate: (entry: { url: string; status: number | null; ok: boolean | null; error: string | null }) => boolean;
  resolve: (hit: { url: string; status: number | null }) => void;
}

function isStreamingResourceType(resourceType: string): boolean {
  const lower = resourceType.toLowerCase();
  return lower === "websocket" || lower === "eventsource";
}

function normalizeHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    out[k] = String(v).slice(0, 2000);
  }
  return out;
}

function isTextMime(mimeType: string | null, resourceType: string): boolean {
  if (mimeType && TEXT_MIME_RE.test(mimeType)) return true;
  const rt = resourceType.toLowerCase();
  return !mimeType && (rt === "fetch" || rt === "xhr" || rt === "document" || rt === "script" || rt === "stylesheet");
}

function formatCdpLocation(stackTrace: unknown): string | null {
  if (!stackTrace || typeof stackTrace !== "object") return null;
  const frames = (stackTrace as { callFrames?: Array<{ url?: string; lineNumber?: number; columnNumber?: number }> }).callFrames;
  if (!Array.isArray(frames) || frames.length === 0) return null;
  const first = frames.find(f => f.url) ?? frames[0];
  if (!first?.url) return null;
  const line = typeof first.lineNumber === "number" ? first.lineNumber + 1 : null;
  const col = typeof first.columnNumber === "number" ? first.columnNumber + 1 : null;
  return line !== null ? `${first.url}:${line}${col !== null ? `:${col}` : ""}` : first.url;
}

export class BrowserPageSession {
  private surface: WebSurface | null = null;
  private surfaceUnsub: (() => void) | null = null;
  private hostRequestMap = new Map<string, { id: number; start: number; resourceType: string }>();
  private lastMainFrameStatus: number | null = null;

  private lease: PageLease | null = null;
  private cdp: CDPSession | null = null;
  private startPromise: Promise<void> | null = null;
  private disposed = false;

  private _status: BrowserStatus;
  private dpr = 2;
  private readonly viewers = new Map<BrowserViewer, ViewerState>();

  // Streaming state: Tier 3 (Host OSR LiveSurface), Tier 2 (hardware WebCodecs), Tier 1 (pipelined Screencast).
  private hostStreamTarget: "none" | "desktop" | "encoded" | "both" = "none";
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
  private networkDetails = new Map<number, InternalNetworkDetail>();
  private readonly requestStarts = new WeakMap<Request, { id: number; start: number; key: string; resourceType: string }>();
  private readonly inFlightRequests = new Map<string, string>();
  private lastNetworkActivityAt = Date.now();
  private readonly networkWaiters = new Set<NetworkWaiter>();
  private nextDialog: PendingDialogPolicy | null = null;
  private lastActDialog: string | null = null;

  constructor(
    readonly id: string,
    private readonly initialConfig: BrowserResourceState,
    private readonly singleton: BrowserSingleton,
    private readonly webSurfaces: WebSurfaceServices,
    private readonly shouldUseHostSurface: () => boolean,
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
    return this.surface !== null || this.lease !== null;
  }

  get usingHostSurface(): boolean {
    return this.surface !== null;
  }

  async refreshEngineAvailability(): Promise<void> {
    const available = await this.isEngineAvailable();
    if (this._status.engineAvailable !== available) {
      this.patchStatus({ engineAvailable: available });
    }
  }

  attachViewer(viewer: BrowserViewer): (message: BrowserUp) => void {
    this.viewers.set(viewer, { width: 0, height: 0, dpr: 1, active: false, codecs: [], liveSurface: false, updatedAt: 0 });
    void this.refreshEngineAvailability().then(() => {
      if (this.viewers.has(viewer)) {
        viewer.send({ type: "status", status: this._status });
        viewer.send({ type: "logs", console: this.consoleEntries, network: this.networkEntries });
        viewer.send({ type: "cursor", cursor: this.lastCursor });
        viewer.send({ type: "ime", ...this.lastIme });
        viewer.send({ type: "surface", surfaceId: this.surface?.id ?? null });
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
    if (this.surface || (this.lease && !this.lease.page.isClosed())) return this._status;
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
    const surface = this.surface;
    const surfaceUnsub = this.surfaceUnsub;
    const cdp = this.cdp;
    const lease = this.lease;
    this.surface = null;
    this.surfaceUnsub = null;
    this.hostStreamTarget = "none";
    this.hostRequestMap.clear();
    this.inFlightRequests.clear();
    this.cdp = null;
    this.lease = null;
    this.videoFailed = false;
    surfaceUnsub?.();
    if (surface) {
      await surface.close().catch(() => {});
      this.onAliveChanged(false);
    }
    if (cdp) {
      try { await cdp.detach(); } catch { /* already detached */ }
    }
    if (lease) {
      await lease.release();
      this.onAliveChanged(false);
    }
    this.broadcastSurfaceId(null);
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
    if (kind === "network" || kind === "all") {
      this.networkEntries = [];
      this.networkDetails.clear();
    }
    this.syncLogCounts();
    this.broadcastLogs();
  }

  async getNetworkDetail(id: number): Promise<NetworkDetail | null> {
    const entry = this.networkEntries.find(item => item.id === id);
    if (!entry) return null;
    const detail = this.networkDetails.get(id);
    if (!detail) {
      return {
        ...entry,
        statusText: null,
        mimeType: null,
        requestHeaders: {},
        requestBody: null,
        responseHeaders: {},
        responseBody: null,
        bodyTruncated: false,
      };
    }

    // Lazily fetch response body over CDP on Host WebSurface when requested.
    if (this.surface && detail.cdpRequestId && !detail.bodyFetched && entry.error === null && entry.status !== null) {
      detail.bodyFetched = true;
      if (isTextMime(detail.mimeType, entry.resourceType)) {
        try {
          const res = await this.surface.cdp<{ body?: string; base64Encoded?: boolean }>("Network.getResponseBody", {
            requestId: detail.cdpRequestId,
          });
          if (typeof res?.body === "string" && !res.base64Encoded) {
            if (res.body.length > MAX_RESPONSE_BODY_CHARS) {
              detail.responseBody = res.body.slice(0, MAX_RESPONSE_BODY_CHARS);
              detail.bodyTruncated = true;
            } else {
              detail.responseBody = res.body;
            }
          }
        } catch {
          /* Body may be evicted or unavailable for redirects/204s. */
        }
      }
    }

    return {
      ...entry,
      statusText: detail.statusText,
      mimeType: detail.mimeType,
      requestHeaders: { ...detail.requestHeaders },
      requestBody: detail.requestBody,
      responseHeaders: { ...detail.responseHeaders },
      responseBody: detail.responseBody,
      bodyTruncated: detail.bodyTruncated,
    };
  }

  async evalForConsole(expression: string): Promise<{ value: string; isError: boolean; truncated: boolean }> {
    const controller = new AbortController();
    try {
      const res = await this.evaluate(expression, controller.signal);
      this.pushConsole({
        id: ++this.logSeq,
        timestamp: Date.now(),
        level: "log",
        text: `> ${expression}\n${res.value}`.slice(0, 2000),
        location: "console",
      });
      return { value: res.value, isError: false, truncated: res.truncated };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.pushConsole({
        id: ++this.logSeq,
        timestamp: Date.now(),
        level: "error",
        text: `> ${expression}\n${message}`.slice(0, 2000),
        location: "console",
      });
      return { value: message, isError: true, truncated: false };
    }
  }

  // -------------------------------------------------------------------------
  // Model tool operations
  // -------------------------------------------------------------------------

  async read(
    target: z.infer<typeof browserReadTargetSchema>,
    signal: AbortSignal,
  ): Promise<z.infer<typeof BrowserRead.schema>> {
    signal.throwIfAborted();
    await this.ensureBackend(signal);
    const source = target?.source ?? "snapshot";
    const maxChars = target?.maxChars ?? 24_000;

    const meta = await this.collectPageMeta();

    if (source === "console") {
      const formatted = formatConsoleLogs(this.consoleEntries, {
        onlyErrors: target?.onlyErrors,
        sinceId: target?.sinceId,
        filter: target?.filter,
        limit: target?.limit,
      });
      return {
        source,
        ...meta,
        content: formatted.content,
        truncated: formatted.truncated,
        totalCount: formatted.totalCount,
        lastId: formatted.lastId,
      };
    }

    if (source === "network") {
      if (target?.requestId !== undefined) {
        const detail = await this.getNetworkDetail(target.requestId);
        if (!detail) {
          throw new BrowserError("not_found", `Network request #${target.requestId} is not in the retained buffer (last ${MAX_LOG_ENTRIES} requests).`);
        }
        const formatted = formatNetworkDetail(detail, maxChars);
        return {
          source,
          ...meta,
          content: formatted.content,
          truncated: formatted.truncated,
          lastId: detail.id,
        };
      }
      const formatted = formatNetworkLogs(this.networkEntries, {
        onlyErrors: target?.onlyErrors,
        sinceId: target?.sinceId,
        resourceType: target?.resourceType,
        filter: target?.filter,
        limit: target?.limit,
      });
      return {
        source,
        ...meta,
        content: formatted.content,
        truncated: formatted.truncated,
        totalCount: formatted.totalCount,
        lastId: formatted.lastId,
      };
    }

    if (source === "dom") {
      const script = buildDomInspectScript({
        ref: target?.ref,
        selector: target?.selector,
        includeStyles: target?.includeStyles,
        maxHtmlChars: maxChars,
      });
      const info = await this.evalInternalScript<DomInspectData>(script, target?.ref);
      const formatted = formatDomInspect(info, maxChars);
      return { source, ...meta, content: formatted.content, truncated: formatted.truncated };
    }

    if (source === "text") {
      const script = buildExtractTextScript({ ref: target?.ref, selector: target?.selector });
      const rawText = await this.evalInternalScript<string>(script, target?.ref);
      const formatted = clipText(String(rawText ?? ""), maxChars);
      return { source, ...meta, content: formatted.content, truncated: formatted.truncated };
    }

    const script = buildExtractSnapshotScript({ ref: target?.ref, selector: target?.selector });
    const extracted = await this.evalInternalScript<{ nodes: SnapshotNode[]; refCount: number }>(script, target?.ref);
    const formatted = formatSnapshot(extracted?.nodes ?? [], maxChars);
    return {
      source: "snapshot",
      ...meta,
      content: formatted.content,
      truncated: formatted.truncated,
      refCount: extracted?.refCount ?? 0,
    };
  }

  async see(
    target: z.infer<typeof browserSeeTargetSchema>,
    signal: AbortSignal,
  ): Promise<{ png: Uint8Array; url: string; title: string; viewport: Viewport; viewportMode: ViewportMode; fullPage: boolean; target?: string }> {
    signal.throwIfAborted();
    await this.ensureBackend(signal);
    const targetLabel = target?.ref ?? target?.selector;
    const fullPage = !targetLabel && (target?.fullPage ?? false);

    if (this.surface) {
      const png = targetLabel
        ? await screenshotElementOnSurface(this.surface, target?.ref, target?.selector, signal)
        : await this.surface.screenshot({ fullPage });
      return {
        png,
        url: await evalOnSurface<string>(this.surface, "location.href").catch(() => this._status.url),
        title: await evalOnSurface<string>(this.surface, "document.title").catch(() => this._status.title),
        viewport: { ...this._status.viewport },
        viewportMode: this._status.viewportMode,
        fullPage,
        ...(targetLabel ? { target: targetLabel } : {}),
      };
    }

    const page = await this.ensurePage(signal);
    const buffer = targetLabel
      ? await this.withTargetLocator(page, target?.ref, target?.selector, loc => loc.screenshot({ type: "png", timeout: 10_000 }))
      : await page.screenshot({ type: "png", fullPage });
    return {
      png: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
      url: page.url(),
      title: await page.title().catch(() => this._status.title),
      viewport: { ...this._status.viewport },
      viewportMode: this._status.viewportMode,
      fullPage,
      ...(targetLabel ? { target: targetLabel } : {}),
    };
  }

  async wait(
    target: z.infer<typeof browserWaitTargetSchema>,
    timeoutSeconds: number | undefined,
    signal: AbortSignal,
  ): Promise<z.infer<typeof BrowserWait.schema>> {
    signal.throwIfAborted();
    await this.ensureBackend(signal);
    const started = Date.now();
    const timeoutMs = timeoutSeconds !== undefined ? Math.round(timeoutSeconds * 1000) : 30_000;

    if (target) {
      const specified = [
        target.selector ? "selector" : null,
        target.text ? "text" : null,
        target.url ? "url" : null,
        target.requestUrl ? "requestUrl" : null,
        target.expression ? "expression" : null,
      ].filter(Boolean);
      if (specified.length > 1) {
        throw new BrowserError("invalid_argument", `Specify at most one wait condition; received: ${specified.join(", ")}.`);
      }
    }

    if (this.surface) {
      const matched = await waitOnSurface(
        this.surface,
        target,
        timeoutMs,
        signal,
        () => this.getNetworkIdleSnapshot(),
        (predicate, ms, sig) => this.waitForNetworkRequest(predicate, ms, sig),
      );
      const url = await evalOnSurface<string>(this.surface, "location.href").catch(() => this._status.url);
      const title = await evalOnSurface<string>(this.surface, "document.title").catch(() => this._status.title);
      this.patchStatus({ url, title });
      return { url, title, elapsedMs: Date.now() - started, matched };
    }

    const page = await this.ensurePage(signal);
    let matched = "loadState:networkidle";
    await this.withAbort(signal, async () => {
      if (target?.requestUrl) {
        const expectedUrl = target.requestUrl;
        const expectedStatus = target.requestStatus;
        const hit = await this.waitForNetworkRequest(
          entry => entry.url.includes(expectedUrl) && (expectedStatus === undefined || entry.status === expectedStatus),
          timeoutMs,
          signal,
        );
        matched = `request:${expectedUrl}${hit.status !== null ? ` (${hit.status})` : ""}`;
        return;
      }
      if (target?.expression) {
        matched = `expression:${target.expression.slice(0, 60)}`;
        await this.pollExpressionOnPlaywright(page, target.expression, timeoutMs, signal);
        return;
      }
      if (!target || (!target.selector && !target.text && !target.url)) {
        const loadState = target?.loadState ?? "networkidle";
        matched = `loadState:${loadState}`;
        if (loadState === "networkidle") {
          await page.waitForLoadState("load", { timeout: timeoutMs });
          await this.waitForNonStreamingIdle(Math.max(500, timeoutMs - (Date.now() - started)), signal);
        } else {
          await page.waitForLoadState(loadState, { timeout: timeoutMs });
        }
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
    await this.ensureBackend(signal);

    // Apply viewport mode / emulation changes first.
    if (args.viewport !== undefined) {
      await this.applyViewportConfig(args.viewport);
    }
    if (args.colorScheme !== undefined) {
      await this.setColorScheme(args.colorScheme);
    }

    const action = args.action ?? (
      args.url
        ? "goto"
        : (args.viewport !== undefined || args.colorScheme !== undefined)
          ? "resize"
          : (args.clearTarget === "console" || args.clearTarget === "network")
            ? "clear_logs"
            : (args.clearTarget === "cookies" || args.clearTarget === "storage")
              ? "clear_storage"
              : "reload"
    );

    if (action === "resize") {
      return this.buildNavigateResult("resize", null);
    }

    if (action === "clear_logs") {
      const target = args.clearTarget === "console" || args.clearTarget === "network" ? args.clearTarget : "all";
      this.clearLogs(target);
      return this.buildNavigateResult("clear_logs", null);
    }

    if (action === "clear_storage") {
      const target = args.clearTarget === "cookies" || args.clearTarget === "storage" ? args.clearTarget : "all";
      await this.clearCurrentOriginStorage(target);
      return this.buildNavigateResult("clear_storage", null);
    }

    const waitUntil = args.waitUntil ?? "domcontentloaded";

    if (this.surface) {
      const surface = this.surface;
      const surfaceWaitUntil = waitUntil === "domcontentloaded" ? "domcontentloaded" : "load";
      this.lastMainFrameStatus = null;
      this.patchStatus({ state: "navigating", error: null });
      try {
        await this.withAbort(signal, async () => {
          if (action === "goto") {
            if (!args.url) throw new BrowserError("invalid_argument", "Provide args.url for goto navigation.");
            await surface.navigate(normalizeUrl(args.url), { waitUntil: surfaceWaitUntil, timeoutMs: 30_000 });
          } else if (action === "back") {
            await surface.goBack({ waitUntil: surfaceWaitUntil, timeoutMs: 15_000 });
          } else if (action === "forward") {
            await surface.goForward({ waitUntil: surfaceWaitUntil, timeoutMs: 15_000 });
          } else {
            await surface.reload({ waitUntil: surfaceWaitUntil, ignoreCache: args.ignoreCache, timeoutMs: 30_000 });
          }
          if (waitUntil === "networkidle") {
            await this.waitForNonStreamingIdle(15_000, signal);
          }
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.patchStatus({ state: "ready", error: message });
        throw error instanceof BrowserError ? error : new BrowserError("navigation_failed", message);
      }
      const url = await evalOnSurface<string>(surface, "location.href").catch(() => this._status.url);
      const title = await evalOnSurface<string>(surface, "document.title").catch(() => this._status.title);
      this.patchStatus({ state: "ready", error: null, url, title });
      return this.buildNavigateResult(action, this.lastMainFrameStatus);
    }

    const page = await this.ensurePage(signal);
    const pwWaitUntil = waitUntil === "networkidle" ? "load" : waitUntil;
    let response: Response | null = null;

    this.patchStatus({ state: "navigating", error: null });
    try {
      await this.withAbort(signal, async () => {
        if (action === "goto") {
          if (!args.url) throw new BrowserError("invalid_argument", "Provide args.url for goto navigation.");
          const normalized = normalizeUrl(args.url);
          response = await page.goto(normalized, { waitUntil: pwWaitUntil, timeout: 30_000 });
        } else if (action === "back") {
          response = await page.goBack({ waitUntil: pwWaitUntil, timeout: 15_000 });
        } else if (action === "forward") {
          response = await page.goForward({ waitUntil: pwWaitUntil, timeout: 15_000 });
        } else {
          if (args.ignoreCache && this.cdp) {
            await this.cdp.send("Page.reload", { ignoreCache: true });
            await page.waitForLoadState(pwWaitUntil, { timeout: 30_000 });
          } else {
            response = await page.reload({ waitUntil: pwWaitUntil, timeout: 30_000 });
          }
        }
        if (waitUntil === "networkidle") {
          await this.waitForNonStreamingIdle(15_000, signal);
        }
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.patchStatus({ state: "ready", error: message });
      throw error instanceof BrowserError ? error : new BrowserError("navigation_failed", message);
    }

    await this.syncPageMetadata(page);
    this.patchStatus({ state: "ready", error: null });
    return this.buildNavigateResult(action, response ? (response as Response).status() : null);
  }

  async act(
    args: z.infer<typeof browserActArgsSchema>,
    signal: AbortSignal,
  ): Promise<z.infer<typeof BrowserAct.schema>> {
    signal.throwIfAborted();
    await this.ensureBackend(signal);

    if (this.surface) {
      const surface = this.surface;
      const beforeUrl = await evalOnSurface<string>(surface, "location.href").catch(() => this._status.url);
      const beforeConsoleId = this.consoleEntries.at(-1)?.id ?? 0;
      const beforeNetworkId = this.networkEntries.at(-1)?.id ?? 0;
      this.lastActDialog = null;
      if (args.dialog) {
        this.nextDialog = { action: args.dialog, text: args.dialogText };
      }
      try {
        await this.withAbort(signal, () => actOnSurface(surface, args, this._status.viewport, signal));
        await new Promise(resolve => setTimeout(resolve, 120));
      } catch (error) {
        if (error instanceof BrowserError) throw error;
        throw new BrowserError("action_failed", error instanceof Error ? error.message : String(error));
      } finally {
        this.nextDialog = null;
      }
      const url = await evalOnSurface<string>(surface, "location.href").catch(() => this._status.url);
      const title = await evalOnSurface<string>(surface, "document.title").catch(() => this._status.title);
      this.patchStatus({ url, title });
      return this.buildActResult(args.action, beforeUrl, url, title, beforeConsoleId, beforeNetworkId);
    }

    const page = await this.ensurePage(signal);
    const beforeUrl = page.url();
    const beforeConsoleId = this.consoleEntries.at(-1)?.id ?? 0;
    const beforeNetworkId = this.networkEntries.at(-1)?.id ?? 0;
    this.lastActDialog = null;

    if (args.dialog) {
      this.nextDialog = { action: args.dialog, text: args.dialogText };
    }

    const button = args.button ?? "left";
    const modifiers = args.modifiers;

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

        if (args.action === "drag") {
          const startPoint = await this.resolvePlaywrightPoint(page, args.ref, args.selector, args.x, args.y);
          if (!startPoint) throw new BrowserError("invalid_argument", "Provide ref, selector, or (x, y) as drag start.");
          const endPoint = await this.resolvePlaywrightPoint(page, args.toRef, args.toSelector, args.toX, args.toY);
          if (!endPoint) throw new BrowserError("invalid_argument", "Provide toRef, toSelector, or (toX, toY) as drag destination.");
          await page.mouse.move(startPoint.x, startPoint.y);
          await page.mouse.down();
          await page.mouse.move(endPoint.x, endPoint.y, { steps: 8 });
          await page.mouse.up();
          return;
        }

        if (args.action === "upload") {
          if (!args.files?.length) throw new BrowserError("invalid_argument", "Provide args.files for upload.");
          if (!args.ref && !args.selector) throw new BrowserError("invalid_argument", "Action upload requires ref or selector.");
          await this.withTargetLocator(page, args.ref, args.selector, loc => loc.setInputFiles(args.files!, { timeout: 10_000 }));
          return;
        }

        if (!args.ref && !args.selector && args.x !== undefined && args.y !== undefined) {
          if (args.action === "hover") { await page.mouse.move(args.x, args.y); return; }
          if (args.action === "click" || args.action === "dblclick") {
            for (const mod of modifiers ?? []) await page.keyboard.down(mod);
            try {
              if (args.action === "click") await page.mouse.click(args.x, args.y, { button });
              else await page.mouse.dblclick(args.x, args.y, { button });
            } finally {
              for (const mod of [...(modifiers ?? [])].reverse()) await page.keyboard.up(mod);
            }
            return;
          }
          throw new BrowserError("invalid_argument", `Action ${args.action} requires ref or selector.`);
        }

        if (!args.ref && !args.selector) {
          throw new BrowserError("invalid_argument", `Action ${args.action} requires ref, selector, or coordinates.`);
        }

        await this.withTargetLocator(page, args.ref, args.selector, async loc => {
          switch (args.action) {
            case "click":
              await loc.click({ timeout: 10_000, button, ...(modifiers?.length ? { modifiers: [...modifiers] } : {}) });
              break;
            case "dblclick":
              await loc.dblclick({ timeout: 10_000, button, ...(modifiers?.length ? { modifiers: [...modifiers] } : {}) });
              break;
            case "hover":
              await loc.hover({ timeout: 10_000, ...(modifiers?.length ? { modifiers: [...modifiers] } : {}) });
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
    return this.buildActResult(args.action, beforeUrl, this._status.url, this._status.title, beforeConsoleId, beforeNetworkId);
  }

  async evaluate(expression: string, signal: AbortSignal): Promise<{ url: string; value: string; truncated: boolean }> {
    signal.throwIfAborted();
    await this.ensureBackend(signal);
    if (this.surface) {
      const surface = this.surface;
      const raw = await this.withAbort(signal, () => evalUserScriptOnSurface(surface, expression));
      const clipped = clipText(raw, 16_000);
      const url = await evalOnSurface<string>(surface, "location.href").catch(() => this._status.url);
      return { url, value: clipped.content, truncated: clipped.truncated };
    }

    const page = await this.ensurePage(signal);
    const wrapped = buildEvalWrapper(expression);
    const raw = await this.withAbort(signal, async () => {
      if (this.cdp) {
        const res = await this.cdp.send("Runtime.evaluate", {
          expression: wrapped,
          awaitPromise: true,
          returnByValue: true,
        }) as { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
        if (res.exceptionDetails) {
          throw new BrowserError(
            "action_failed",
            res.exceptionDetails.exception?.description || res.exceptionDetails.text || "JavaScript evaluation error.",
          );
        }
        return String(res.result?.value ?? "undefined");
      }
      const out = await page.evaluate(wrapped);
      return String(out ?? "undefined");
    });
    const clipped = clipText(raw, 16_000);
    return { url: page.url(), value: clipped.content, truncated: clipped.truncated };
  }

  async setViewport(viewport: Viewport, dpr?: number, mobile?: boolean): Promise<void> {
    const clamped: Viewport = {
      width: Math.max(200, Math.min(3840, Math.round(viewport.width))),
      height: Math.max(160, Math.min(2160, Math.round(viewport.height))),
    };
    const nextDpr = dpr !== undefined ? Math.max(1, Math.min(3, dpr)) : this.dpr;
    const nextMobile = mobile !== undefined ? mobile : this._status.mobile;
    const sizeChanged = this._status.viewport.width !== clamped.width || this._status.viewport.height !== clamped.height;
    const dprChanged = this.dpr !== nextDpr;
    const mobileChanged = this._status.mobile !== nextMobile;
    this.dpr = nextDpr;
    if (sizeChanged || mobileChanged) {
      this.patchStatus({ viewport: clamped, mobile: nextMobile });
    }
    if (this.surface) {
      if (sizeChanged || dprChanged) {
        await this.surface.setViewport({ width: clamped.width, height: clamped.height, dpr: nextDpr });
      }
      if (mobileChanged || sizeChanged) {
        await this.surface.cdp("Emulation.setTouchEmulationEnabled", { enabled: nextMobile }).catch(() => {});
      }
      await this.syncStream(sizeChanged || dprChanged);
      return;
    }
    if (this.lease && !this.lease.page.isClosed()) {
      if (sizeChanged) {
        await this.lease.page.setViewportSize(clamped);
      }
      if (this.cdp && (sizeChanged || dprChanged || mobileChanged)) {
        await this.applyDeviceMetrics(clamped, nextDpr, nextMobile);
      }
      await this.syncStream(sizeChanged || dprChanged);
    }
  }

  async setViewportMode(
    mode: "auto" | "fixed",
    options?: { width: number; height: number; mobile?: boolean; dpr?: number },
  ): Promise<void> {
    if (mode === "auto") {
      this.patchStatus({ viewportMode: "auto", mobile: false });
      const primary = this.primaryActiveViewer();
      if (primary) {
        await this.setViewport({ width: primary.width, height: primary.height }, primary.dpr, false);
      } else {
        await this.setViewport(this.initialConfig.viewport, 2, false);
      }
      return;
    }
    if (!options) return;
    this.patchStatus({ viewportMode: "fixed" });
    await this.setViewport(
      { width: options.width, height: options.height },
      options.dpr ?? 2,
      options.mobile ?? false,
    );
  }

  async setColorScheme(colorScheme: ColorScheme): Promise<void> {
    if (this._status.colorScheme !== colorScheme) {
      this.patchStatus({ colorScheme });
    }
    await this.applyColorScheme(colorScheme);
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  private async applyViewportConfig(config: BrowserViewportConfig): Promise<void> {
    if (config === null) {
      await this.setViewportMode("auto");
      return;
    }
    const preset = config.preset ? VIEWPORT_PRESETS[config.preset] : null;
    const width = config.width ?? preset?.width;
    const height = config.height ?? preset?.height;
    if (width === undefined || height === undefined) {
      throw new BrowserError("invalid_argument", "Provide either viewport.preset or both viewport.width and viewport.height.");
    }
    const mobile = config.mobile ?? preset?.mobile ?? false;
    const dpr = config.deviceScaleFactor ?? preset?.dpr ?? 2;
    await this.setViewportMode("fixed", { width, height, mobile, dpr });
  }

  private async applyColorScheme(colorScheme: ColorScheme): Promise<void> {
    const features = colorScheme === "no-preference"
      ? []
      : [{ name: "prefers-color-scheme", value: colorScheme }];
    if (this.surface) {
      await this.surface.cdp("Emulation.setEmulatedMedia", { features }).catch(() => {});
      return;
    }
    if (this.cdp) {
      await this.cdp.send("Emulation.setEmulatedMedia", { features }).catch(() => {});
    }
  }

  private async clearCurrentOriginStorage(target: "cookies" | "storage" | "all"): Promise<void> {
    const currentUrl = this._status.url;
    let origin: string | null = null;
    try {
      const parsed = new URL(currentUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") origin = parsed.origin;
    } catch {
      /* about:blank or invalid */
    }
    const sendCdp = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T | null> => {
      try {
        if (this.surface) return (await this.surface.cdp(method, params as Record<string, never>)) as unknown as T;
        if (this.cdp) return (await this.cdp.send(method as never, params as never)) as unknown as T;
      } catch {
        /* Ignore unsupported CDP command. */
      }
      return null;
    };

    if ((target === "storage" || target === "all") && origin) {
      await sendCdp("Storage.clearDataForOrigin", {
        origin,
        storageTypes: "appcache,cache_storage,indexeddb,local_storage,service_workers,websql",
      });
      await this.evalInternalScript("(() => { try { sessionStorage.clear(); } catch {} return true; })()").catch(() => {});
    }
    if ((target === "cookies" || target === "all") && origin) {
      const res = await sendCdp<{ cookies?: Array<{ name: string; domain?: string; path?: string }> }>("Network.getCookies", { urls: [currentUrl] });
      for (const cookie of res?.cookies ?? []) {
        await sendCdp("Network.deleteCookies", {
          name: cookie.name,
          url: currentUrl,
          ...(cookie.domain ? { domain: cookie.domain } : {}),
          ...(cookie.path ? { path: cookie.path } : {}),
        });
      }
    }
  }

  private async collectPageMeta(): Promise<{
    url: string;
    title: string;
    viewport: Viewport;
    viewportMode: ViewportMode;
    consoleErrors: number;
    networkErrors: number;
    lastDialog: string | null;
  }> {
    let url = this._status.url;
    let title = this._status.title;
    if (this.surface) {
      url = await evalOnSurface<string>(this.surface, "location.href").catch(() => url);
      title = await evalOnSurface<string>(this.surface, "document.title").catch(() => title);
    } else if (this.lease && !this.lease.page.isClosed()) {
      url = this.lease.page.url();
      title = await this.lease.page.title().catch(() => title);
    }
    return {
      url,
      title,
      viewport: { ...this._status.viewport },
      viewportMode: this._status.viewportMode,
      consoleErrors: this._status.errorCount,
      networkErrors: this._status.networkErrorCount,
      lastDialog: this._status.lastDialog,
    };
  }

  private async evalInternalScript<T>(script: string, refForError?: string): Promise<T> {
    try {
      if (this.surface) {
        return await evalOnSurface<T>(this.surface, script);
      }
      if (this.cdp) {
        const res = await this.cdp.send("Runtime.evaluate", {
          expression: script,
          awaitPromise: true,
          returnByValue: true,
        }) as { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
        if (res.exceptionDetails) {
          throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Script error");
        }
        return res.result?.value as T;
      }
      const page = this.lease?.page;
      if (!page || page.isClosed()) throw new BrowserError("page_unavailable", "The browser page is not open.");
      return (await page.evaluate(script)) as T;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("STALE_REF:")) {
        throw new BrowserError("stale_ref", `Element ref "${refForError ?? ""}" is not available or detached. Call read to obtain fresh refs.`);
      }
      if (error instanceof BrowserError) throw error;
      throw new BrowserError("action_failed", msg);
    }
  }

  private buildNavigateResult(action: string, status: number | null): z.infer<typeof BrowserNavigate.schema> {
    return {
      action,
      url: this._status.url,
      title: this._status.title,
      status,
      viewport: { ...this._status.viewport },
      viewportMode: this._status.viewportMode,
      mobile: this._status.mobile,
      colorScheme: this._status.colorScheme,
      canGoBack: this._status.canGoBack,
      canGoForward: this._status.canGoForward,
      consoleErrors: this._status.errorCount,
      networkErrors: this._status.networkErrorCount,
    };
  }

  private buildActResult(
    action: string,
    beforeUrl: string,
    url: string,
    title: string,
    beforeConsoleId: number,
    beforeNetworkId: number,
  ): z.infer<typeof BrowserAct.schema> {
    const newConsoleErrors = this.consoleEntries
      .filter(entry => entry.id > beforeConsoleId && (entry.level === "error" || entry.level === "pageerror"))
      .slice(-5)
      .map(entry => entry.text);
    const newNetworkErrors = this.networkEntries
      .filter(entry => entry.id > beforeNetworkId && (entry.error !== null || (entry.status !== null && entry.status >= 400)))
      .slice(-5)
      .map(entry => `[#${entry.id}] ${entry.method} ${entry.error ?? entry.status} ${entry.url}`);
    return {
      action,
      url,
      title,
      navigated: url !== beforeUrl,
      dialog: this.lastActDialog,
      newConsoleErrors,
      newNetworkErrors,
    };
  }

  private getNetworkIdleSnapshot(): NetworkIdleSnapshot {
    let inFlight = 0;
    for (const type of this.inFlightRequests.values()) {
      if (!isStreamingResourceType(type)) inFlight++;
    }
    return { inFlight, lastActivityAt: this.lastNetworkActivityAt };
  }

  private async waitForNonStreamingIdle(timeoutMs: number, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      signal.throwIfAborted();
      const snap = this.getNetworkIdleSnapshot();
      if (snap.inFlight === 0 && Date.now() - snap.lastActivityAt >= NETWORK_IDLE_QUIET_MS) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new BrowserError("timeout", `Timed out after ${timeoutMs}ms waiting for network idle.`);
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, 100);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new BrowserError("cancelled", "The browser operation was cancelled."));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  private waitForNetworkRequest(
    predicate: (entry: { url: string; status: number | null; ok: boolean | null; error: string | null }) => boolean,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<{ url: string; status: number | null }> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        this.networkWaiters.delete(waiter);
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      };
      const waiter: NetworkWaiter = {
        predicate,
        resolve: hit => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(hit);
        },
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new BrowserError("cancelled", "The browser operation was cancelled."));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new BrowserError("timeout", `Timed out after ${timeoutMs}ms waiting for matching network request.`));
      }, timeoutMs);

      this.networkWaiters.add(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private notifyNetworkWaiters(entry: NetworkEntry): void {
    if (this.networkWaiters.size === 0) return;
    for (const waiter of [...this.networkWaiters]) {
      if (waiter.predicate(entry)) {
        waiter.resolve({ url: entry.url, status: entry.status });
      }
    }
  }

  private async pollExpressionOnPlaywright(page: Page, expression: string, timeoutMs: number, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const wrapped = buildEvalWrapper(expression);
    const checkScript = `(async () => {
      const raw = await ${wrapped};
      if (raw === "undefined" || raw === "null" || raw === "false" || raw === "0" || raw === '""') return false;
      return true;
    })()`;
    while (true) {
      signal.throwIfAborted();
      try {
        let truthy = false;
        if (this.cdp) {
          const res = await this.cdp.send("Runtime.evaluate", {
            expression: checkScript,
            awaitPromise: true,
            returnByValue: true,
          }) as { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
          if (res.exceptionDetails) {
            throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Expression error");
          }
          truthy = Boolean(res.result?.value);
        } else {
          truthy = Boolean(await page.evaluate(checkScript));
        }
        if (truthy) return;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!msg.includes("Execution context was destroyed") && !msg.includes("Cannot find context")) {
          throw error;
        }
      }
      if (Date.now() >= deadline) {
        throw new BrowserError("timeout", `Timed out after ${timeoutMs}ms waiting for expression.`);
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  private async resolvePlaywrightPoint(
    page: Page,
    ref: string | undefined,
    selector: string | undefined,
    x: number | undefined,
    y: number | undefined,
  ): Promise<{ x: number; y: number } | null> {
    if (ref || selector) {
      return this.withTargetLocator(page, ref, selector, async loc => {
        await loc.scrollIntoViewIfNeeded({ timeout: 10_000 });
        const box = await loc.boundingBox();
        if (!box) throw new BrowserError("action_failed", `Target (${ref ?? selector}) has no bounding box.`);
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      });
    }
    if (x !== undefined && y !== undefined) return { x, y };
    return null;
  }

  // -------------------------------------------------------------------------
  // Internal lifecycle, CDP bindings & multi-tier streaming
  // -------------------------------------------------------------------------

  private async ensureBackend(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.surface && (!this.lease || this.lease.page.isClosed())) {
      await this.start();
    }
    if (!this.surface && (!this.lease || this.lease.page.isClosed())) {
      throw new BrowserError("page_unavailable", "The browser page could not be started.");
    }
  }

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
    const initialViewport: Viewport = this._status.viewportMode === "fixed"
      ? this._status.viewport
      : activeViewer
        ? {
            width: Math.max(200, Math.min(3840, activeViewer.width)),
            height: Math.max(160, Math.min(2160, activeViewer.height)),
          }
        : this._status.viewport;
    if (this._status.viewportMode === "auto" && activeViewer) {
      this.dpr = Math.max(1, Math.min(3, activeViewer.dpr));
    }
    this.patchStatus({ state: "starting", error: null, viewport: initialViewport });

    // Tier 3: Prefer zero-copy host offscreen web surfaces on desktop when available.
    if (this.shouldUseHostSurface()) {
      const targetUrl = this._status.url || this.initialConfig.url;
      const initialUrl = targetUrl && targetUrl !== "about:blank" ? normalizeUrl(targetUrl) : "about:blank";
      let surface: WebSurface;
      try {
        surface = await this.webSurfaces.create({
          partition: "shared",
          url: "about:blank",
          viewport: { width: initialViewport.width, height: initialViewport.height, dpr: this.dpr },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const available = await this.isEngineAvailable();
        this.patchStatus({ state: "error", error: message, engineAvailable: available });
        throw error;
      }

      if (this.disposed) {
        await surface.close().catch(() => {});
        return;
      }

      this.surface = surface;
      this.onAliveChanged(true);
      this.surfaceUnsub = surface.onEvent(event => this.handleHostSurfaceEvent(event));

      // Wire CDP diagnostics, dialog handling, emulation, and IME anchor tracking.
      await surface.cdp("Runtime.enable").catch(() => {});
      await surface.cdp("Network.enable").catch(() => {});
      await surface.cdp("Page.enable").catch(() => {});
      await surface.cdp("Runtime.addBinding", { name: IME_BINDING }).catch(() => {});
      await surface.cdp("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_INTERACTION_SCRIPT }).catch(() => {});
      await surface.cdp("Runtime.evaluate", { expression: PAGE_INTERACTION_SCRIPT }).catch(() => {});
      if (this._status.mobile) {
        await surface.cdp("Emulation.setTouchEmulationEnabled", { enabled: true }).catch(() => {});
      }
      if (this._status.colorScheme !== "no-preference") {
        await this.applyColorScheme(this._status.colorScheme);
      }

      this.broadcastSurfaceId(surface.id);
      await this.syncStream(true);

      if (initialUrl !== "about:blank") {
        this.patchStatus({ state: "navigating", url: initialUrl, error: null, engineAvailable: true });
        try {
          await surface.navigate(initialUrl, { waitUntil: "domcontentloaded", timeoutMs: 30_000 });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.patchStatus({ state: "ready", error: message, engineAvailable: true });
          return;
        }
      }

      const url = await evalOnSurface<string>(surface, "location.href").catch(() => initialUrl);
      const title = await evalOnSurface<string>(surface, "document.title").catch(() => "");
      this.patchStatus({ state: "ready", url, title, error: null, engineAvailable: true });
      return;
    }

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
      if (this._status.viewportMode === "auto" && activeViewer) {
        this.dpr = Math.max(1, Math.min(2, activeViewer.dpr));
      }
      await this.applyDeviceMetrics(initialViewport, this.dpr, this._status.mobile);
      if (this._status.colorScheme !== "no-preference") {
        await this.applyColorScheme(this._status.colorScheme);
      }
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

  private handleHostSurfaceEvent(event: WebSurfaceEvent): void {
    switch (event.kind) {
      case "cursor":
        if (event.cursor !== this.lastCursor) {
          this.lastCursor = event.cursor;
          for (const viewer of this.viewers.keys()) {
            try { viewer.send({ type: "cursor", cursor: event.cursor }); } catch { /* closed */ }
          }
        }
        return;
      case "navigated":
        if (typeof event.status === "number") {
          this.lastMainFrameStatus = event.status;
        }
        this.patchStatus({ url: event.url, canGoBack: event.canGoBack, canGoForward: event.canGoForward });
        return;
      case "title":
        this.patchStatus({ title: event.title });
        return;
      case "loading":
        this.patchStatus({ state: event.loading ? "navigating" : "ready" });
        return;
      case "popup":
        if (this.surface && event.url && event.url !== "about:blank") {
          void this.surface.navigate(event.url).catch(() => {});
        }
        return;
      case "frame":
        for (const [viewer, state] of this.viewers.entries()) {
          if (!state.active || state.liveSurface) continue;
          try {
            viewer.send({ type: "frame", data: event.data, width: event.width, height: event.height, sessionId: 0 });
          } catch { /* closed */ }
        }
        return;
      case "closed":
        if (this.surface) {
          this.surface = null;
          this.surfaceUnsub?.();
          this.surfaceUnsub = null;
          this.hostStreamTarget = "none";
          this.hostRequestMap.clear();
          this.inFlightRequests.clear();
          this.onAliveChanged(false);
          this.broadcastSurfaceId(null);
          if (!this.disposed) {
            this.patchStatus({ state: "inactive", canGoBack: false, canGoForward: false });
          }
        }
        return;
      case "cdp":
        this.handleHostCdpEvent(event.method, event.params);
        return;
    }
  }

  private handleHostCdpEvent(method: string, rawParams: unknown): void {
    const params = (rawParams && typeof rawParams === "object" ? rawParams : {}) as Record<string, unknown>;
    if (method === "Runtime.bindingCalled") {
      if (typeof params.name === "string" && typeof params.payload === "string") {
        this.handleRuntimeBinding(params.name, params.payload);
      }
      return;
    }
    if (method === "Page.javascriptDialogOpening") {
      const dialogType = typeof params.type === "string" ? params.type : "alert";
      const message = typeof params.message === "string" ? params.message : "";
      const label = `[${dialogType}] ${message}`;
      this.lastActDialog = label;
      this.patchStatus({ lastDialog: label });
      const policy = this.nextDialog;
      this.nextDialog = null;
      void this.surface?.cdp("Page.handleJavaScriptDialog", {
        accept: policy?.action === "accept",
        ...(policy?.text !== undefined ? { promptText: policy.text } : {}),
      }).catch(() => {});
      return;
    }
    if (method === "Runtime.consoleAPICalled") {
      const type = typeof params.type === "string" ? params.type : "log";
      const args = Array.isArray(params.args) ? params.args : [];
      const text = args
        .map(item => formatCdpRemoteObject(item as CdpRemoteObject))
        .join(" ")
        .slice(0, 2000);
      const location = formatCdpLocation(params.stackTrace);
      this.pushConsole({ id: ++this.logSeq, timestamp: Date.now(), level: type, text, location });
      return;
    }
    if (method === "Runtime.exceptionThrown") {
      const details = params.exceptionDetails as {
        text?: string;
        url?: string;
        lineNumber?: number;
        columnNumber?: number;
        stackTrace?: unknown;
        exception?: { description?: string };
      } | undefined;
      const text = (details?.exception?.description || details?.text || "Uncaught exception").slice(0, 2000);
      let location = formatCdpLocation(details?.stackTrace);
      if (!location && details?.url) {
        const line = typeof details.lineNumber === "number" ? details.lineNumber + 1 : null;
        const col = typeof details.columnNumber === "number" ? details.columnNumber + 1 : null;
        location = line !== null ? `${details.url}:${line}${col !== null ? `:${col}` : ""}` : details.url;
      }
      this.pushConsole({ id: ++this.logSeq, timestamp: Date.now(), level: "pageerror", text, location });
      return;
    }
    if (method === "Network.requestWillBeSent") {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const req = params.request as { method?: string; url?: string; headers?: unknown; postData?: string } | undefined;
      if (!requestId || !req) return;
      const resourceType = typeof params.type === "string" ? params.type.toLowerCase() : "other";
      const id = ++this.logSeq;
      this.hostRequestMap.set(requestId, { id, start: Date.now(), resourceType });
      this.inFlightRequests.set(requestId, resourceType);
      this.lastNetworkActivityAt = Date.now();
      if (this.hostRequestMap.size > MAX_LOG_ENTRIES * 2) {
        const oldest = this.hostRequestMap.keys().next().value;
        if (oldest) {
          this.hostRequestMap.delete(oldest);
          this.inFlightRequests.delete(oldest);
        }
      }
      const postData = typeof req.postData === "string" ? req.postData.slice(0, MAX_REQUEST_BODY_CHARS) : null;
      this.pushNetwork(
        {
          id,
          timestamp: Date.now(),
          method: req.method ?? "GET",
          url: (req.url ?? "").slice(0, 2000),
          resourceType,
          status: null,
          ok: null,
          error: null,
          durationMs: null,
        },
        {
          cdpRequestId: requestId,
          statusText: null,
          mimeType: null,
          requestHeaders: normalizeHeaders(req.headers),
          requestBody: postData,
          responseHeaders: {},
          responseBody: null,
          bodyTruncated: false,
          bodyFetched: false,
        },
      );
      return;
    }
    if (method === "Network.responseReceived") {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const info = this.hostRequestMap.get(requestId);
      const res = params.response as { status?: number; statusText?: string; headers?: unknown; mimeType?: string } | undefined;
      if (!info || !res || typeof res.status !== "number") return;
      const status = res.status;
      if (info.resourceType === "document" && this.lastMainFrameStatus === null) {
        this.lastMainFrameStatus = status;
      }
      const detail = this.networkDetails.get(info.id);
      if (detail) {
        detail.statusText = typeof res.statusText === "string" ? res.statusText : null;
        detail.mimeType = typeof res.mimeType === "string" ? res.mimeType : null;
        detail.responseHeaders = normalizeHeaders(res.headers);
      }
      this.updateNetwork(info.id, entry => ({
        ...entry,
        status,
        ok: status >= 200 && status < 400,
        durationMs: Date.now() - info.start,
      }));
      return;
    }
    if (method === "Network.loadingFinished") {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      if (requestId) {
        this.inFlightRequests.delete(requestId);
        this.lastNetworkActivityAt = Date.now();
        const info = this.hostRequestMap.get(requestId);
        if (info) {
          const entry = this.networkEntries.find(item => item.id === info.id);
          if (entry) this.notifyNetworkWaiters(entry);
        }
      }
      return;
    }
    if (method === "Network.loadingFailed") {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      this.inFlightRequests.delete(requestId);
      this.lastNetworkActivityAt = Date.now();
      const info = this.hostRequestMap.get(requestId);
      if (!info) return;
      const errorText = typeof params.errorText === "string" ? params.errorText : "failed";
      const canceled = params.canceled === true || errorText === "net::ERR_ABORTED";
      const updated = this.updateNetwork(info.id, entry => ({
        ...entry,
        ok: canceled ? null : false,
        error: errorText,
        durationMs: Date.now() - info.start,
      }));
      if (updated) this.notifyNetworkWaiters(updated);
    }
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
    this.inFlightRequests.clear();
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
      const key = `pw-${id}`;
      const resourceType = request.resourceType();
      this.requestStarts.set(request, { id, start: Date.now(), key, resourceType });
      this.inFlightRequests.set(key, resourceType);
      this.lastNetworkActivityAt = Date.now();
      const postData = request.postData();
      this.pushNetwork(
        {
          id,
          timestamp: Date.now(),
          method: request.method(),
          url: request.url().slice(0, 2000),
          resourceType,
          status: null,
          ok: null,
          error: null,
          durationMs: null,
        },
        {
          statusText: null,
          mimeType: null,
          requestHeaders: normalizeHeaders(request.headers()),
          requestBody: postData ? postData.slice(0, MAX_REQUEST_BODY_CHARS) : null,
          responseHeaders: {},
          responseBody: null,
          bodyTruncated: false,
          bodyFetched: false,
        },
      );
    });
    page.on("response", response => {
      const info = this.requestStarts.get(response.request());
      if (!info) return;
      const headers = normalizeHeaders(response.headers());
      const contentType = headers["content-type"] ?? headers["Content-Type"] ?? null;
      const mimeType = contentType ? contentType.split(";")[0]?.trim() ?? null : null;
      const detail = this.networkDetails.get(info.id);
      if (detail) {
        detail.statusText = response.statusText() || null;
        detail.mimeType = mimeType;
        detail.responseHeaders = headers;
      }
      this.updateNetwork(info.id, entry => ({
        ...entry,
        status: response.status(),
        ok: response.ok(),
        durationMs: Date.now() - info.start,
      }));
      if (detail && isTextMime(mimeType, info.resourceType)) {
        detail.bodyFetched = true;
        void response.text().then(body => {
          if (body.length > MAX_RESPONSE_BODY_CHARS) {
            detail.responseBody = body.slice(0, MAX_RESPONSE_BODY_CHARS);
            detail.bodyTruncated = true;
          } else {
            detail.responseBody = body;
          }
        }).catch(() => {});
      }
    });
    page.on("requestfinished", request => {
      const info = this.requestStarts.get(request);
      if (!info) return;
      this.inFlightRequests.delete(info.key);
      this.lastNetworkActivityAt = Date.now();
      const entry = this.networkEntries.find(item => item.id === info.id);
      if (entry) this.notifyNetworkWaiters(entry);
    });
    page.on("requestfailed", request => {
      const info = this.requestStarts.get(request);
      if (!info) return;
      this.inFlightRequests.delete(info.key);
      this.lastNetworkActivityAt = Date.now();
      const errorText = request.failure()?.errorText ?? "failed";
      const canceled = errorText === "net::ERR_ABORTED";
      const updated = this.updateNetwork(info.id, entry => ({
        ...entry,
        ok: canceled ? null : false,
        error: errorText,
        durationMs: Date.now() - info.start,
      }));
      if (updated) this.notifyNetworkWaiters(updated);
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
        viewer.send({ type: "surface", surfaceId: this.surface?.id ?? null });
        if (this.surface) {
          await this.syncStream(true);
        } else if (this.lease && !this.lease.page.isClosed()) {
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
          dpr: Math.max(1, Math.min(3, message.dpr || 1)),
          active: message.active,
          codecs: message.codecs ?? prev?.codecs ?? [],
          liveSurface: message.liveSurface ?? prev?.liveSurface ?? false,
          updatedAt: Date.now(),
        });
        await this.syncViewportFromViewers();
        if (becameActive && this.surface) {
          viewer.send({ type: "surface", surfaceId: this.surface.id });
        } else if (becameActive && this.videoSpec) {
          this.replayGopToViewer(viewer);
          await this.lease?.videoBridge?.requestKeyFrame(this.videoSpec.tabId);
        }
        return;
      }
      case "ack":
        return;
      case "keyframe":
        if (this.videoSpec) {
          await this.lease?.videoBridge?.requestKeyFrame(this.videoSpec.tabId);
        }
        return;
      case "viewport":
        await this.setViewport({ width: message.width, height: message.height });
        return;
      case "viewport-mode":
        if (message.mode === "auto") {
          await this.setViewportMode("auto");
        } else {
          await this.setViewportMode("fixed", {
            width: message.width,
            height: message.height,
            mobile: message.mobile,
            dpr: message.dpr,
          });
        }
        return;
      case "color-scheme":
        await this.setColorScheme(message.colorScheme);
        return;
      case "navigate": {
        const normalized = normalizeUrl(message.url);
        this.patchStatus({ url: normalized, error: null });
        if (this.surface) {
          this.patchStatus({ state: "navigating", error: null });
          try {
            await this.surface.navigate(normalized, { waitUntil: "domcontentloaded", timeoutMs: 30_000 });
          } catch (error) {
            this.patchStatus({ state: "ready", error: error instanceof Error ? error.message : String(error) });
          }
          const url = await evalOnSurface<string>(this.surface, "location.href").catch(() => normalized);
          const title = await evalOnSurface<string>(this.surface, "document.title").catch(() => this._status.title);
          this.patchStatus({ state: "ready", url, title });
        } else if (!this.lease || this.lease.page.isClosed()) {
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
        if (this.surface) {
          if (message.action === "stop") {
            await this.surface.stop().catch(() => {});
            this.patchStatus({ state: "ready" });
            return;
          }
          this.patchStatus({ state: "navigating", error: null });
          try {
            if (message.action === "back") await this.surface.goBack({ waitUntil: "domcontentloaded", timeoutMs: 15_000 });
            else if (message.action === "forward") await this.surface.goForward({ waitUntil: "domcontentloaded", timeoutMs: 15_000 });
            else await this.surface.reload({ waitUntil: "domcontentloaded", ignoreCache: message.ignoreCache, timeoutMs: 30_000 });
          } catch (error) {
            this.patchStatus({ error: error instanceof Error ? error.message : String(error) });
          }
          this.patchStatus({ state: "ready" });
          return;
        }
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
          else if (message.ignoreCache && this.cdp) {
            await this.cdp.send("Page.reload", { ignoreCache: true });
            await page.waitForLoadState("domcontentloaded", { timeout: 30_000 });
          } else {
            await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
          }
        } catch (error) {
          this.patchStatus({ error: error instanceof Error ? error.message : String(error) });
        }
        await this.syncPageMetadata(page);
        this.patchStatus({ state: "ready" });
        return;
      }
      case "mouse": {
        if (this.surface) {
          await this.surface.sendMouse({
            action: message.action,
            x: message.x,
            y: message.y,
            button: message.button,
            buttons: message.buttons,
            clickCount: message.clickCount,
            deltaX: message.deltaX,
            deltaY: message.deltaY,
            modifiers: message.modifiers,
          }).catch(() => {});
          return;
        }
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
        if (this.surface) {
          await this.surface.sendKey({
            action: message.action,
            key: message.key,
            code: message.code,
            text: message.text,
            keyCode: message.keyCode,
            modifiers: message.modifiers,
            commands: message.commands,
          }).catch(() => {});
          return;
        }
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
          modifiers: message.modifiers ?? 0,
          ...(message.action === "down" && message.commands?.length ? { commands: [...message.commands] } : {}),
        }).catch(() => {});
        return;
      }
      case "clipboard": {
        if (this.surface) {
          const text = await this.surface.edit(message.action).catch(() => "");
          if (typeof text === "string" && text) {
            try { viewer.send({ type: "clipboard", text }); } catch { /* closed */ }
          }
          return;
        }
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

  private async applyDeviceMetrics(viewport: Viewport, dpr: number, mobile: boolean): Promise<void> {
    if (!this.cdp) return;
    await this.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: dpr,
      mobile,
    }).catch(() => {});
    await this.cdp.send("Emulation.setTouchEmulationEnabled", { enabled: mobile }).catch(() => {});
  }

  private async syncViewportFromViewers(): Promise<void> {
    if (this._status.viewportMode === "fixed") {
      await this.syncStream();
      return;
    }
    const primary = this.primaryActiveViewer();
    if (primary) {
      await this.setViewport({ width: primary.width, height: primary.height }, primary.dpr, false);
    } else {
      await this.syncStream();
    }
  }

  private async syncStream(forceRestart = false): Promise<void> {
    if (this.surface) {
      const activeViewers = [...this.viewers.values()].filter(v => v.active && v.width > 0 && v.height > 0);
      if (activeViewers.length === 0) {
        if (this.hostStreamTarget !== "none") {
          this.hostStreamTarget = "none";
          await this.surface.setStreaming(false).catch(() => {});
        }
        return;
      }
      const hasDesktop = activeViewers.some(v => v.liveSurface);
      const hasRemote = activeViewers.some(v => !v.liveSurface);
      const nextTarget: "desktop" | "encoded" | "both" = hasDesktop && hasRemote ? "both" : hasDesktop ? "desktop" : "encoded";
      if (!forceRestart && this.hostStreamTarget === nextTarget) return;
      this.hostStreamTarget = nextTarget;
      await this.surface.setStreaming(true, { target: nextTarget, frameRate: 60 }).catch(() => {});
      return;
    }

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
      const dpr = Math.max(1, Math.min(2, this._status.viewportMode === "fixed" ? this.dpr : primary.dpr));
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
    const dpr = Math.max(1, Math.min(2, this._status.viewportMode === "fixed" ? this.dpr : primary.dpr));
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
    if (this.surface && this.hostStreamTarget !== "none") {
      this.hostStreamTarget = "none";
      await this.surface.setStreaming(false).catch(() => {});
    }
    await Promise.all([this.stopVideoStream(), this.stopScreencast()]);
  }

  private handleScreencastFrame(payload: { data: string; sessionId: number; metadata?: { deviceWidth?: number; deviceHeight?: number } }): void {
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
      const lookup = await page.evaluate(
        ({ storeKey, attr, targetRef, value }: { storeKey: string; attr: string; targetRef: string; value: string }) => {
          const map = (globalThis as Record<string, unknown>)[storeKey];
          if (!(map instanceof Map)) return { found: false, inSubframe: false };
          const weak = map.get(targetRef) as WeakRef<Element> | undefined;
          const el = weak?.deref();
          if (!el || !el.isConnected) return { found: false, inSubframe: false };
          el.setAttribute(attr, value);
          return { found: true, inSubframe: el.ownerDocument !== document };
        },
        { storeKey: REF_STORE_KEY, attr: TRANSIENT_REF_ATTR, targetRef: ref, value: token },
      );
      if (!lookup.found) {
        throw new BrowserError("stale_ref", `Element ref "${ref}" is not available or detached. Call read to obtain fresh refs.`);
      }
      const attrSelector = `[${TRANSIENT_REF_ATTR}="${token}"]`;
      try {
        if (lookup.inSubframe) {
          for (const frame of page.frames()) {
            const loc = frame.locator(attrSelector).first();
            if ((await loc.count().catch(() => 0)) > 0) {
              return await run(loc);
            }
          }
        }
        return await run(page.locator(attrSelector).first());
      } finally {
        await page.evaluate(
          ({ storeKey, attr, targetRef, value }: { storeKey: string; attr: string; targetRef: string; value: string }) => {
            const map = (globalThis as Record<string, unknown>)[storeKey];
            const el = map instanceof Map ? (map.get(targetRef) as WeakRef<Element> | undefined)?.deref() : null;
            if (el?.getAttribute(attr) === value) {
              el.removeAttribute(attr);
              return;
            }
            document.querySelector(`[${attr}="${value}"]`)?.removeAttribute(attr);
          },
          { storeKey: REF_STORE_KEY, attr: TRANSIENT_REF_ATTR, targetRef: ref, value: token },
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

  private pushNetwork(entry: NetworkEntry, detail: InternalNetworkDetail): void {
    this.networkEntries.push(entry);
    this.networkDetails.set(entry.id, detail);
    if (this.networkEntries.length > MAX_LOG_ENTRIES) {
      const dropped = this.networkEntries.slice(0, this.networkEntries.length - MAX_LOG_ENTRIES);
      for (const item of dropped) this.networkDetails.delete(item.id);
      this.networkEntries = this.networkEntries.slice(-MAX_LOG_ENTRIES);
    }
    this.syncLogCounts();
    this.broadcastLogs();
  }

  private updateNetwork(id: number, updater: (entry: NetworkEntry) => NetworkEntry): NetworkEntry | null {
    const idx = this.networkEntries.findIndex(item => item.id === id);
    if (idx === -1) return null;
    const next = updater(this.networkEntries[idx]!);
    this.networkEntries[idx] = next;
    this.syncLogCounts();
    this.broadcastLogs();
    return next;
  }

  private syncLogCounts(): void {
    const errorCount = this.consoleEntries.filter(e => e.level === "error" || e.level === "pageerror").length;
    const networkErrorCount = this.networkEntries.filter(e =>
      (e.error !== null && e.error !== "net::ERR_ABORTED") || (e.status !== null && e.status >= 400),
    ).length;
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

  private broadcastSurfaceId(surfaceId: string | null): void {
    for (const viewer of this.viewers.keys()) {
      try { viewer.send({ type: "surface", surfaceId }); } catch { /* closed */ }
    }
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
