import { mkdir } from "node:fs/promises";
import type { BrowserContext, Page } from "playwright-core";
import type { BrowserSettings, Viewport } from "./contract.ts";
import type { BrowserEngineManager } from "./engine.ts";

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
  private readonly leases = new Map<string, Page>();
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
      if (existing && !existing.isClosed() && this.context) {
        this.crashListeners.set(leaseId, onCrash);
        return this.makeLease(leaseId, existing, this.context);
      }

      const context = await this.ensureContext();
      let page: Page;
      if (this.initialPage && !this.initialPage.isClosed()) {
        page = this.initialPage;
        this.initialPage = null;
      } else {
        page = await context.newPage();
      }
      await page.setViewportSize(viewport);
      this.leases.set(leaseId, page);
      this.crashListeners.set(leaseId, onCrash);
      this.onLeaseCountChanged();
      return this.makeLease(leaseId, page, context);
    });
  }

  release(leaseId: string): Promise<void> {
    return this.enqueue(async () => {
      const page = this.leases.get(leaseId);
      this.leases.delete(leaseId);
      this.crashListeners.delete(leaseId);
      if (!page) return;

      const context = this.context;
      if (this.leases.size === 0 && context) {
        this.context = null;
        this.initialPage = null;
        try {
          await context.close();
        } catch (error) {
          this.logError("Failed to close shared Chromium context.", error);
        }
      } else if (!page.isClosed()) {
        try {
          await page.close({ runBeforeUnload: false });
        } catch {
          /* Page already closed. */
        }
      }
      this.onLeaseCountChanged();
    });
  }

  closeAll(): Promise<void> {
    return this.enqueue(async () => {
      const context = this.context;
      const listeners = [...this.crashListeners.values()];
      this.context = null;
      this.initialPage = null;
      this.leases.clear();
      this.crashListeners.clear();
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

  private makeLease(id: string, page: Page, context: BrowserContext): PageLease {
    let released = false;
    return {
      id,
      page,
      context,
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

    let context: BrowserContext;
    try {
      context = await pw.chromium.launchPersistentContext(this.engine.profileDir, {
        executablePath: resolved.executablePath,
        headless: settings.headless,
        viewport: null,
        args: [
          "--disable-blink-features=AutomationControlled",
          "--no-first-run",
          "--no-default-browser-check",
          ...(settings.headless ? ["--force-device-scale-factor=2"] : []),
        ],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new BrowserError("launch_failed", `Failed to launch Chromium (${resolved.source}): ${message}`);
    }

    this.context = context;
    this.initialPage = context.pages()[0] ?? null;

    context.once("close", () => {
      if (this.context !== context) return;
      this.context = null;
      this.initialPage = null;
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
