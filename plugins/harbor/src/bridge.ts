import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { scored, type Options } from "./report.ts";

const events = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("plan"), revision: z.string(), manifest: z.record(z.string(), z.string()), directory: z.string() }),
  z.object({ kind: z.literal("begin"), trial: z.string(), task: z.string() }),
  z.object({ kind: z.literal("start"), trial: z.string(), instruction: z.string() }),
  z.object({ kind: z.literal("exec"), id: z.string(), stdout: z.string(), stderr: z.string(), exitCode: z.number() }),
  z.object({ kind: z.literal("error"), id: z.string(), message: z.string() }),
  z.object({ kind: z.literal("end"), trial: z.string() }),
  scored.extend({ kind: z.literal("scored") }),
  z.object({ kind: z.literal("failure"), code: z.string(), message: z.string() }),
  z.object({ kind: z.enum(["done", "cancelled"]) }),
]);
type Event = z.infer<typeof events>;
type Reply = Extract<Event, { kind: "exec" }>;
type Finish = { reason: string; session: string; position: string | null };

export function launch(cwd: string, job: string, options: Options,
  notify: (event: Extract<Event, { kind: "begin" | "plan" | "scored" }>) => void,
  run: (trial: string, text: string, signal: AbortSignal) => Promise<Finish>) {
  const child = spawn("wsl.exe", ["-d", "Ubuntu-24.04", "--exec", "bash", "-c",
    'exec ~/asterism-eval/.venv/bin/python -B bridge.py'], { cwd, windowsHide: true });
  let binding: { trial: string; controller: AbortController } | undefined;
  const pending = new Map<string, PromiseWithResolvers<Reply>>();
  const send = (data: unknown) => child.stdin.write(JSON.stringify(data) + "\n");
  let log = "", cancelled = false, done = false, failure: unknown;
  child.stderr.setEncoding("utf8").on("data", text => { log = (log + text).slice(-1800); });
  function release() {
    binding?.controller.abort();
    binding = undefined;
    for (const request of pending.values()) request.reject(new Error("Harbor environment closed"));
    pending.clear();
  }
  function cancel() {
    if (cancelled || done) return;
    cancelled = true;
    release();
    child.stdin.end();
  }
  function fail(error: unknown) { failure ??= error; cancel(); }
  const result = new Promise<"cancelled" | "finished">((resolve, reject) => {
    child.stdin.on("error", fail);
    child.on("error", fail);
    child.on("close", code => {
      release();
      if (failure) reject(failure);
      else if (cancelled) resolve("cancelled");
      else if (code === 0 && done) resolve("finished");
      else reject(new Error(log || `Bridge exited: ${code}`));
    });
    createInterface({ input: child.stdout }).on("line", line => {
      if (cancelled) return;
      try {
        const data = events.parse(JSON.parse(line));
        switch (data.kind) {
          case "start": {
            const controller = new AbortController();
            binding = { trial: data.trial, controller };
            void run(data.trial, data.instruction, controller.signal).then(info => {
              if (!controller.signal.aborted) send({ kind: "finish", trial: data.trial, ...info });
            }).catch(error => { if (!controller.signal.aborted) fail(error); });
            break;
          }
          case "exec": pending.get(data.id)?.resolve(data); pending.delete(data.id); break;
          case "error": pending.get(data.id)?.reject(new Error(data.message)); pending.delete(data.id); break;
          case "end": if (data.trial === binding?.trial) release(); break;
          case "failure": fail(new Error(`${data.code}: ${data.message}`)); break;
          case "cancelled": cancel(); break;
          case "done": done = true; break;
          default: notify(data);
        }
      } catch (error) { fail(error); }
    });
  });
  send({ job, ...options });
  return { result, cancel, async exec(trial: string, command: string, signal: AbortSignal) {
    if (binding?.trial !== trial) throw new Error("Inactive trial");
    signal.throwIfAborted();
    const id = randomUUID(), request = Promise.withResolvers<Reply>();
    pending.set(id, request);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      send({ kind: "exec", id, trial, command });
      return await request.promise;
    } finally { signal.removeEventListener("abort", cancel); }
  } };
}
