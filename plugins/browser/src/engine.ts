import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, readdir, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { PluginContext } from "@asterism-app/sdk/runtime";
import {
  EngineStatusChanged,
  type BrowserSettings,
  type EngineInstallState,
  type EngineStatus,
} from "./contract.ts";
import { parseInstallProgress } from "./url.ts";

type PlaywrightModule = typeof import("playwright-core");

const INSTALL_TASK_KEY = "chromium.install";

const SYSTEM_BROWSER_CANDIDATES: Record<string, readonly string[]> = {
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ],
  win32: [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ],
  linux: [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/usr/bin/microsoft-edge",
  ],
};

async function exists(filePath: string): Promise<boolean> {
  if (!filePath) return false;
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function directorySize(dir: string): Promise<number> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    let total = 0;
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) total += await directorySize(full);
      else if (entry.isFile()) {
        const info = await stat(full).catch(() => null);
        if (info) total += info.size;
      }
    }
    return total;
  } catch {
    return 0;
  }
}

function resolvePlaywrightCliPath(): string {
  const req = createRequire(import.meta.url);
  const pkgJsonPath = req.resolve("playwright-core/package.json");
  return join(dirname(pkgJsonPath), "cli.js");
}

export interface ResolvedEngine {
  source: "host" | "custom" | "managed" | "system";
  executablePath: string;
}

export class BrowserEngineManager {
  readonly cacheDir: string;
  readonly managedBrowsersDir: string;
  readonly profileDir: string;
  private playwrightPromise: Promise<PlaywrightModule> | null = null;
  private installState: EngineInstallState = { status: "idle", progress: null, message: "", error: null };
  private activeInstallChild: ChildProcess | null = null;
  private readonly leaseCount: () => number;

  constructor(
    private readonly plugin: PluginContext,
    private readonly getSettings: () => BrowserSettings,
    leaseCount: () => number,
  ) {
    this.cacheDir = plugin.cacheDir;
    this.managedBrowsersDir = join(plugin.cacheDir, "browsers");
    this.profileDir = join(plugin.dir, "profile");
    this.leaseCount = leaseCount;
  }

  /** Lazy-load playwright-core AFTER binding PLAYWRIGHT_BROWSERS_PATH to the plugin cache directory. */
  async playwright(): Promise<PlaywrightModule> {
    if (!this.playwrightPromise) {
      process.env.PLAYWRIGHT_BROWSERS_PATH = this.managedBrowsersDir;
      this.playwrightPromise = import("playwright-core");
    }
    return this.playwrightPromise;
  }

  async managedExecutablePath(): Promise<string | null> {
    const pw = await this.playwright();
    const expected = pw.chromium.executablePath();
    return (await exists(expected)) ? expected : null;
  }

  async detectSystemBrowser(): Promise<string | null> {
    const candidates = SYSTEM_BROWSER_CANDIDATES[process.platform] ?? [];
    for (const candidate of candidates) {
      if (await exists(candidate)) return candidate;
    }
    return null;
  }

  async resolveEngine(): Promise<ResolvedEngine | null> {
    const settings = this.getSettings();
    const custom = settings.executablePath.trim();
    if (custom && (await exists(custom))) {
      return { source: "custom", executablePath: custom };
    }
    if (this.plugin.webSurfaces.available) {
      return { source: "host", executablePath: "built-in" };
    }
    const managed = await this.managedExecutablePath();
    if (managed) {
      return { source: "managed", executablePath: managed };
    }
    if (settings.useSystemChromeFallback) {
      const system = await this.detectSystemBrowser();
      if (system) return { source: "system", executablePath: system };
    }
    return null;
  }

  async status(): Promise<EngineStatus> {
    const [managedPath, systemDetectedPath, resolved, externalProfileSize, hostPartitionSize] = await Promise.all([
      this.managedExecutablePath(),
      this.detectSystemBrowser(),
      this.resolveEngine(),
      directorySize(this.profileDir),
      this.plugin.webSurfaces.available
        ? this.plugin.webSurfaces.partitionSize("shared").catch(() => 0)
        : Promise.resolve(0),
    ]);
    const activeSource = resolved?.source ?? "none";
    const profileSizeBytes = activeSource === "host"
      ? hostPartitionSize + externalProfileSize
      : externalProfileSize;
    return {
      managedInstalled: managedPath !== null,
      managedPath,
      managedBrowsersDir: this.managedBrowsersDir,
      systemDetectedPath,
      activeSource,
      activePath: resolved?.executablePath ?? null,
      profileDir: this.profileDir,
      profileSizeBytes,
      activeLeases: this.leaseCount(),
      install: { ...this.installState },
    };
  }

  async publishStatus(): Promise<EngineStatus> {
    const snapshot = await this.status();
    try {
      this.plugin.ipc.events.publish(EngineStatusChanged, snapshot);
    } catch {
      /* Plugin shutting down. */
    }
    return snapshot;
  }

  startInstall(mirrorOverride?: string): EngineInstallState {
    if (this.plugin.tasks.has(INSTALL_TASK_KEY)) {
      return { ...this.installState };
    }
    const mirror = (mirrorOverride ?? this.getSettings().downloadMirror).trim();
    this.installState = {
      status: "downloading",
      progress: 0,
      message: "Preparing Chromium download...",
      error: null,
    };
    void this.publishStatus();

    const started = this.plugin.tasks.start(INSTALL_TASK_KEY, async signal => {
      try {
        await mkdir(this.managedBrowsersDir, { recursive: true });
        const cliPath = resolvePlaywrightCliPath();
        await this.runInstaller(cliPath, mirror, signal);
        if (signal.aborted) {
          this.installState = { status: "cancelled", progress: null, message: "Download cancelled.", error: null };
        } else {
          const installed = await this.managedExecutablePath();
          if (!installed) {
            throw new Error("Installer finished but Chromium executable was not found.");
          }
          this.installState = { status: "succeeded", progress: 1, message: "Chromium installed.", error: null };
        }
      } catch (error) {
        if (signal.aborted) {
          this.installState = { status: "cancelled", progress: null, message: "Download cancelled.", error: null };
        } else {
          const message = error instanceof Error ? error.message : String(error);
          this.plugin.log.error(`Chromium download failed: ${message}`);
          this.installState = { status: "failed", progress: null, message: "Download failed.", error: message };
        }
      } finally {
        this.activeInstallChild = null;
        await this.publishStatus();
      }
    }, { affectsHistory: false });

    if (!started) {
      return { ...this.installState };
    }
    return { ...this.installState };
  }

  cancelInstall(): void {
    this.plugin.tasks.cancel(INSTALL_TASK_KEY);
    if (this.activeInstallChild && !this.activeInstallChild.killed) {
      this.activeInstallChild.kill("SIGTERM");
    }
  }

  async removeManagedChromium(): Promise<EngineStatus> {
    if (this.plugin.tasks.has(INSTALL_TASK_KEY)) {
      throw new Error("Cannot remove Chromium while a download is in progress.");
    }
    await rm(this.managedBrowsersDir, { recursive: true, force: true });
    this.installState = { status: "idle", progress: null, message: "", error: null };
    return this.publishStatus();
  }

  async clearProfile(closeSharedContext: () => Promise<void>): Promise<EngineStatus> {
    await closeSharedContext();
    if (this.plugin.webSurfaces.available) {
      await this.plugin.webSurfaces.clearPartition("shared").catch(() => {});
    }
    await rm(this.profileDir, { recursive: true, force: true });
    return this.publishStatus();
  }

  private runInstaller(cliPath: string, mirror: string, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        PLAYWRIGHT_BROWSERS_PATH: this.managedBrowsersDir,
      };
      if (mirror) env.PLAYWRIGHT_DOWNLOAD_HOST = mirror;

      const child = spawn(process.execPath, [cliPath, "install", "chromium", "--no-shell"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.activeInstallChild = child;

      let lastErrorLine = "";
      let lastPublish = 0;

      const handleChunk = (chunk: Buffer, isErr: boolean) => {
        const text = chunk.toString("utf8");
        const lines = text.split(/[\r\n]+/).map(line => line.trim()).filter(Boolean);
        for (const line of lines) {
          if (isErr) lastErrorLine = line;
          const pct = parseInstallProgress(line);
          if (pct !== null) {
            this.installState = { ...this.installState, progress: pct, message: line.slice(0, 160) };
          } else {
            this.installState = { ...this.installState, message: line.slice(0, 160) };
          }
        }
        const now = Date.now();
        if (now - lastPublish >= 250) {
          lastPublish = now;
          void this.publishStatus();
        }
      };

      child.stdout?.on("data", chunk => handleChunk(chunk, false));
      child.stderr?.on("data", chunk => handleChunk(chunk, true));

      const onAbort = () => {
        if (!child.killed) child.kill("SIGTERM");
      };
      signal.addEventListener("abort", onAbort, { once: true });

      child.once("error", error => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      });
      child.once("exit", (code, sig) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          resolve();
          return;
        }
        if (code === 0) resolve();
        else reject(new Error(lastErrorLine || `Chromium installer exited with code ${code ?? sig ?? "unknown"}.`));
      });
    });
  }
}
