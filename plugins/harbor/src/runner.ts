import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { delimiter } from "node:path";
import type { ActiveProcess } from "./contracts.ts";

const maxOutputChars = 64_000;

export function detectHarborCli(command: string): { available: boolean; version: string | null } {
  try {
    const out = execFileSync(command, ["--version"], { encoding: "utf8", timeout: 8_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
    return { available: true, version: out || "unknown" };
  } catch {
    return { available: false, version: null };
  }
}

export class HarborCliRunner {
  private child: ChildProcess | null = null;
  private state: ActiveProcess | null = null;

  snapshot(): ActiveProcess | null {
    return this.state ? { ...this.state } : null;
  }

  start(
    kind: "run" | "upload",
    label: string,
    command: string,
    args: readonly string[],
    options: { pythonPath?: string; extraEnv?: Record<string, string> } = {},
  ): ActiveProcess {
    if (this.child) throw new Error("Another Harbor command is already running.");
    const env: NodeJS.ProcessEnv = { ...process.env, ...options.extraEnv };
    if (options.pythonPath) {
      env.PYTHONPATH = env.PYTHONPATH ? `${options.pythonPath}${delimiter}${env.PYTHONPATH}` : options.pythonPath;
    }
    const child = spawn(command, [...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    const state: ActiveProcess = {
      kind,
      label,
      startedAt: Date.now(),
      running: true,
      exitCode: null,
      output: `$ ${command} ${args.join(" ")}\n`,
    };
    this.child = child;
    this.state = state;

    const append = (chunk: string) => {
      state.output = (state.output + chunk).slice(-maxOutputChars);
    };
    child.stdout?.setEncoding("utf8").on("data", append);
    child.stderr?.setEncoding("utf8").on("data", append);
    child.on("error", error => {
      append(`\n[error] ${error.message}\n`);
      state.running = false;
      state.exitCode = 1;
      if (this.child === child) this.child = null;
    });
    child.on("close", code => {
      state.running = false;
      state.exitCode = code ?? 1;
      if (this.child === child) this.child = null;
    });

    return { ...state };
  }

  stop(): void {
    if (!this.child) return;
    this.child.kill("SIGTERM");
  }
}
