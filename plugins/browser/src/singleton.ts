import { mkdir } from "node:fs/promises";
import type { BrowserContext, Page } from "playwright-core";
import type { BrowserSettings, Viewport } from "./contract.ts";
import type { BrowserEngineManager } from "./engine.ts";
import { PAGE_INTERACTION_SCRIPT } from "./page-interaction.ts";
import { ensureCaptureExtension, VideoStreamBridge } from "./video-bridge.ts";

export class BrowserError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "BrowserError";
  }
}

export interface PageLease {
  readonly id: string;
  readonly page: Page;
  readonly context: BrowserContext;
  readonly tabId: number | null;
  readonly videoBridge: VideoStreamBridge | null;
  release(): Promise<void>;
}

/**
 * Lazy plugin-level persistent Chromium singleton managed by explicit page leases.
 * All browser resources share one persistent profile (cookies, logins, storage),
 * while each active resource owns one Page and holds one lease. When the last lease
 * releases, the underlying Chromium process closes cleanly.
 */
export class BrowserSingleton {
  private context: BrowserContext | null = null;
  private initialPage: Page | null = null;
  private initialTabId: number | null = null;
  private videoBridge: VideoStreamBridge | null = null;
  private readonly leases = new Map<string, { page: Page; tabId: number | null }>();
  private readonly crashListeners = new Map<string, () => void>();
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly engine: BrowserEngineManager,
    private readonly getSettings: () => BrowserSettings,
    private readonly onLeaseCountChanged: () => void,
    private readonly logError: (message: string, error?: unknown) => void,
  ) {}

  get activeLeaseCount(): number {
    return this.leases.size;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  acquire(leaseId: string, viewport: Viewport, onCrash: () => void): Promise<PageLease> {
    return this.enqueue(async () => {
      const existing = this.leases.get(leaseId);
      if (existing && !existing.page.isClosed() && this.context) {
        this.crashListeners.set(leaseId, onCrash);
        return this.makeLease(leaseId, existing.page, this.context, existing.tabId, this.videoBridge);
      }

      const context = await this.ensureContext();
      let page: Page;
      let tabId: number | null = null;
      if (this.initialPage && !this.initialPage.isClosed()) {
        page = this.initialPage;
        tabId = this.initialTabId;
        this.initialPage = null;
        this.initialTabId = null;
      } else {
        const beforeIds = this.videoBridge?.available ? new Set(await this.videoBridge.listTabIds()) : null;
        page = await context.newPage();
        if (beforeIds && this.videoBridge?.available) {
          const afterIds = await this.videoBridge.listTabIds();
          tabId = afterIds.find(id => !beforeIds.has(id)) ?? null;
        }
      }
      await page.setViewportSize(viewport);
      this.leases.set(leaseId, { page, tabId });
      this.crashListeners.set(leaseId, onCrash);
      this.onLeaseCountChanged();
      return this.makeLease(leaseId, page, context, tabId, this.videoBridge);
    });
  }

  release(leaseId: string): Promise<void> {
    return this.enqueue(async () => {
      const entry = this.leases.get(leaseId);
      this.leases.delete(leaseId);
      this.crashListeners.delete(leaseId);
      if (!entry) return;

      const context = this.context;
      const bridge = this.videoBridge;
      if (this.leases.size === 0 && context) {
        this.context = null;
        this.initialPage = null;
        this.initialTabId = null;
        this.videoBridge = null;
        if (bridge) {
          await bridge.close().catch(() => {});
        }
        try {
          await context.close();
        } catch (error) {
          this.logError("Failed to close shared Chromium context.", error);
        }
      } else {
        if (bridge && entry.tabId !== null) {
          await bridge.stopCapture(entry.tabId).catch(() => {});
        }
        if (!entry.page.isClosed()) {
          try {
            await entry.page.close({ runBeforeUnload: false });
          } catch {
            /* Page already closed. */
          }
        }
      }
      this.onLeaseCountChanged();
    });
  }

  closeAll(): Promise<void> {
    return this.enqueue(async () => {
      const context = this.context;
      const bridge = this.videoBridge;
      const listeners = [...this.crashListeners.values()];
      this.context = null;
      this.initialPage = null;
      this.initialTabId = null;
      this.videoBridge = null;
      this.leases.clear();
      this.crashListeners.clear();
      if (bridge) {
        await bridge.close().catch(() => {});
      }
      if (context) {
        try {
          await context.close();
        } catch (error) {
          this.logError("Failed to close shared Chromium context during shutdown.", error);
        }
      }
      for (const notify of listeners) {
        try { notify(); } catch { /* ignore */ }
      }
      this.onLeaseCountChanged();
    });
  }

  private makeLease(
    id: string,
    page: Page,
    context: BrowserContext,
    tabId: number | null,
    videoBridge: VideoStreamBridge | null,
  ): PageLease {
    let released = false;
    return {
      id,
      page,
      context,
      tabId,
      videoBridge,
      release: () => {
        if (released) return Promise.resolve();
        released = true;
        return this.release(id);
      },
    };
  }

  private async ensureContext(): Promise<BrowserContext> {
    if (this.context) return this.context;
    const resolved = await this.engine.resolveEngine();
    if (!resolved) {
      throw new BrowserError(
        "no_engine",
        "No Chromium engine is installed. Open Browser Settings to download Chromium or configure a browser executable.",
      );
    }
    const settings = this.getSettings();
    const pw = await this.engine.playwright();
    await mkdir(this.engine.profileDir, { recursive: true });

    let extFiles: { extDir: string; extensionId: string } | null = null;
    let bridge: VideoStreamBridge | null = null;
    try {
      extFiles = await ensureCaptureExtension(this.engine.cacheDir);
      bridge = new VideoStreamBridge(this.logError);
      await bridge.startServer();
    } catch (error) {
      this.logError("Failed to prepare hardware video bridge; will use screencast.", error);
      if (bridge) await bridge.close().catch(() => {});
      bridge = null;
      extFiles = null;
    }

    const args: string[] = [
      "--disable-blink-features=AutomationControlled",
      "--no-first-run",
      "--no-default-browser-check",
    ];
    if (settings.headless) {
      args.push("--headless=new", "--force-device-scale-factor=2");
    }
    if (extFiles) {
      args.push(
        `--disable-extensions-except=${extFiles.extDir}`,
        `--load-extension=${extFiles.extDir}`,
        `--allowlisted-extension-id=${extFiles.extensionId}`,
      );
    }

    let context: BrowserContext;
    try {
      context = await pw.chromium.launchPersistentContext(this.engine.profileDir, {
        executablePath: resolved.executablePath,
        headless: settings.headless,
        viewport: null,
        args,
      });
    } catch (error) {
      if (bridge) await bridge.close().catch(() => {});
      const message = error instanceof Error ? error.message : String(error);
      throw new BrowserError("launch_failed", `Failed to launch Chromium (${resolved.source}): ${message}`);
    }

    await context.addInitScript(PAGE_INTERACTION_SCRIPT).catch(error => {
      this.logError("Failed to register page interaction init script.", error);
    });

    this.context = context;
    this.initialPage = context.pages()[0] ?? null;
    if (this.initialPage && !this.initialPage.isClosed()) {
      await this.initialPage.evaluate(PAGE_INTERACTION_SCRIPT).catch(() => {});
    }

    if (bridge && extFiles) {
      const attached = await bridge.attachContext(context, extFiles.extensionId);
      if (attached) {
        this.videoBridge = bridge;
        const tabIds = await bridge.listTabIds();
        this.initialTabId = tabIds[0] ?? null;
      } else {
        await bridge.close().catch(() => {});
        this.videoBridge = null;
        this.initialTabId = null;
      }
    }

    context.once("close", () => {
      if (this.context !== context) return;
      const closingBridge = this.videoBridge;
      this.context = null;
      this.initialPage = null;
      this.initialTabId = null;
      this.videoBridge = null;
      if (closingBridge) void closingBridge.close().catch(() => {});
      const listeners = [...this.crashListeners.values()];
      this.leases.clear();
      this.crashListeners.clear();
      for (const notify of listeners) {
        try { notify(); } catch { /* ignore */ }
      }
      this.onLeaseCountChanged();
    });

    return context;
  }
}
