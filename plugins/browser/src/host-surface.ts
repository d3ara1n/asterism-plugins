import type { Json } from "@asterism-app/sdk/contracts";
import type { WebSurface } from "@asterism-app/sdk/runtime";
import type { z } from "zod";
import type { browserActArgsSchema, browserWaitTargetSchema } from "./contract.ts";
import { REF_STORE_KEY } from "./snapshot.ts";
import { BrowserError } from "./singleton.ts";

interface CdpEvalResult {
  result?: { value?: unknown; description?: string; subtype?: string };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

/** Evaluate a JS expression inside a Host WebSurface via CDP Runtime.evaluate and return its JSON value. */
export async function evalOnSurface<T = unknown>(surface: WebSurface, expression: string): Promise<T> {
  const res = await surface.cdp<Json>("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  }) as unknown as CdpEvalResult;
  if (res?.exceptionDetails) {
    const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "JavaScript evaluation error.";
    throw new BrowserError("action_failed", msg);
  }
  return res?.result?.value as T;
}

/** Resolve an element by snapshot ref or CSS selector on a Host WebSurface and perform an interaction. */
export async function actOnSurface(
  surface: WebSurface,
  args: z.infer<typeof browserActArgsSchema>,
  viewport: { width: number; height: number },
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();

  if (args.action === "press") {
    const key = args.key;
    if (!key) throw new BrowserError("invalid_argument", "Provide args.key for press.");
    if (args.ref || args.selector) {
      await focusSurfaceTarget(surface, args.ref, args.selector);
    }
    await dispatchPressKey(surface, key);
    return;
  }

  if (args.action === "scroll") {
    const dx = args.deltaX ?? 0;
    const dy = args.deltaY ?? 500;
    let x = args.x ?? Math.round(viewport.width / 2);
    let y = args.y ?? Math.round(viewport.height / 2);
    if (args.ref || args.selector) {
      const box = await locateSurfaceTarget(surface, args.ref, args.selector);
      x = Math.round(box.x + box.width / 2);
      y = Math.round(box.y + box.height / 2);
    }
    await surface.sendMouse({ action: "move", x, y, buttons: 0, clickCount: 0, modifiers: 0 });
    await surface.sendMouse({ action: "wheel", x, y, deltaX: dx, deltaY: dy, modifiers: 0 });
    return;
  }

  if (!args.ref && !args.selector && args.x !== undefined && args.y !== undefined) {
    const x = Math.round(args.x);
    const y = Math.round(args.y);
    if (args.action === "hover") {
      await surface.sendMouse({ action: "move", x, y, buttons: 0, clickCount: 0, modifiers: 0 });
      return;
    }
    if (args.action === "click" || args.action === "dblclick") {
      await clickPoint(surface, x, y, args.action === "dblclick" ? 2 : 1);
      return;
    }
    throw new BrowserError("invalid_argument", `Action ${args.action} requires ref or selector.`);
  }

  if (!args.ref && !args.selector) {
    throw new BrowserError("invalid_argument", `Action ${args.action} requires ref, selector, or coordinates.`);
  }

  switch (args.action) {
    case "click":
    case "dblclick":
    case "hover": {
      const box = await locateSurfaceTarget(surface, args.ref, args.selector);
      const x = Math.round(box.x + box.width / 2);
      const y = Math.round(box.y + box.height / 2);
      if (args.action === "hover") {
        await surface.sendMouse({ action: "move", x, y, buttons: 0, clickCount: 0, modifiers: 0 });
      } else {
        await clickPoint(surface, x, y, args.action === "dblclick" ? 2 : 1);
      }
      return;
    }
    case "fill": {
      if (args.text === undefined) throw new BrowserError("invalid_argument", "Provide args.text for fill.");
      const box = await locateSurfaceTarget(surface, args.ref, args.selector);
      await clickPoint(surface, Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2), 1);
      await surface.edit("selectAll");
      await surface.sendKey({ action: "down", key: "Backspace", code: "Backspace", keyCode: 8, modifiers: 0 });
      await surface.sendKey({ action: "up", key: "Backspace", code: "Backspace", keyCode: 8, modifiers: 0 });
      if (args.text) {
        await surface.sendKey({ action: "insert", text: args.text });
      }
      return;
    }
    case "type": {
      if (args.text === undefined) throw new BrowserError("invalid_argument", "Provide args.text for type.");
      const box = await locateSurfaceTarget(surface, args.ref, args.selector);
      await clickPoint(surface, Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2), 1);
      if (args.text) {
        await surface.sendKey({ action: "insert", text: args.text });
      }
      return;
    }
    case "select": {
      if (args.value === undefined) throw new BrowserError("invalid_argument", "Provide args.value for select.");
      const ok = await evalOnSurface<boolean>(surface, buildResolveScript(args.ref, args.selector, `
        if (!(el instanceof HTMLSelectElement)) throw new Error("Target element is not a <select>.");
        const desired = ${JSON.stringify(args.value)};
        const opt = Array.from(el.options).find(o => o.value === desired || o.text.trim() === desired);
        if (!opt) throw new Error("Option not found: " + desired);
        el.value = opt.value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      `));
      if (!ok) throw new BrowserError("action_failed", "Could not select option.");
      return;
    }
    case "check":
    case "uncheck": {
      const wantChecked = args.action === "check";
      const state = await evalOnSurface<{ already: boolean; x: number; y: number }>(surface, buildResolveScript(args.ref, args.selector, `
        el.scrollIntoView({ block: "center", inline: "center" });
        const rect = el.getBoundingClientRect();
        const checked = "checked" in el ? Boolean(el.checked) : el.getAttribute("aria-checked") === "true";
        return { already: checked === ${wantChecked ? "true" : "false"}, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      `));
      if (!state.already) {
        await clickPoint(surface, state.x, state.y, 1);
      }
      return;
    }
  }
}

/** Poll a wait condition on a Host WebSurface until satisfied, aborted, or timed out. */
export async function waitOnSurface(
  surface: WebSurface,
  target: z.infer<typeof browserWaitTargetSchema>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  const check = async (): Promise<string | null> => {
    if (!target || (!target.selector && !target.text && !target.url)) {
      const loadState = target?.loadState ?? "networkidle";
      const ready = await evalOnSurface<string>(surface, "document.readyState");
      const satisfied = loadState === "domcontentloaded"
        ? ready === "interactive" || ready === "complete"
        : ready === "complete";
      return satisfied ? `loadState:${loadState}` : null;
    }
    if (target.url) {
      const current = await evalOnSurface<string>(surface, "location.href");
      return current.includes(target.url) ? `url:${target.url}` : null;
    }
    const desired = target.state ?? "visible";
    if (target.selector) {
      const matched = await evalOnSurface<boolean>(surface, `(() => {
        const el = document.querySelector(${JSON.stringify(target.selector)});
        if (!el) return ${desired === "detached" || desired === "hidden" ? "true" : "false"};
        if (${JSON.stringify(desired)} === "attached") return true;
        if (${JSON.stringify(desired)} === "detached") return false;
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const visible = s.display !== "none" && s.visibility !== "hidden" && s.opacity !== "0" && r.width > 0 && r.height > 0;
        return ${JSON.stringify(desired)} === "visible" ? visible : !visible;
      })()`);
      return matched ? `selector:${target.selector} (${desired})` : null;
    }
    if (target.text) {
      const matched = await evalOnSurface<boolean>(surface, `(() => {
        const text = (document.body?.innerText || "");
        const has = text.includes(${JSON.stringify(target.text)});
        return ${desired === "hidden" || desired === "detached" ? "!has" : "has"};
      })()`);
      return matched ? `text:${target.text} (${desired})` : null;
    }
    return null;
  };

  while (true) {
    signal.throwIfAborted();
    const matched = await check();
    if (matched) return matched;
    if (Date.now() >= deadline) {
      throw new BrowserError("timeout", `Timed out after ${timeoutMs}ms waiting for page condition.`);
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

function buildResolveScript(ref: string | undefined, selector: string | undefined, body: string): string {
  const lookup = ref
    ? `
      const map = globalThis[${JSON.stringify(REF_STORE_KEY)}];
      const el = map instanceof Map ? map.get(${JSON.stringify(ref)})?.deref() : null;
      if (!el || !el.isConnected) throw new Error(${JSON.stringify(`STALE_REF:${ref}`)});
    `
    : `
      const el = document.querySelector(${JSON.stringify(selector ?? "")});
      if (!el) throw new Error(${JSON.stringify(`Selector not found: ${selector ?? ""}`)});
    `;
  return `(() => { ${lookup} ${body} })()`;
}

async function locateSurfaceTarget(
  surface: WebSurface,
  ref: string | undefined,
  selector: string | undefined,
): Promise<{ x: number; y: number; width: number; height: number }> {
  try {
    return await evalOnSurface<{ x: number; y: number; width: number; height: number }>(
      surface,
      buildResolveScript(ref, selector, `
        el.scrollIntoView({ block: "center", inline: "center" });
        const rect = el.getBoundingClientRect();
        return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
      `),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("STALE_REF:")) {
      throw new BrowserError("stale_ref", `Element ref "${ref}" is not available or detached. Call read to obtain fresh refs.`);
    }
    throw error;
  }
}

async function focusSurfaceTarget(surface: WebSurface, ref: string | undefined, selector: string | undefined): Promise<void> {
  try {
    await evalOnSurface(surface, buildResolveScript(ref, selector, `
      if (el instanceof HTMLElement) el.focus();
      return true;
    `));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("STALE_REF:")) {
      throw new BrowserError("stale_ref", `Element ref "${ref}" is not available or detached. Call read to obtain fresh refs.`);
    }
    throw error;
  }
}

async function clickPoint(surface: WebSurface, x: number, y: number, clickCount: number): Promise<void> {
  await surface.sendMouse({ action: "move", x, y, buttons: 0, clickCount: 0, modifiers: 0 });
  for (let i = 1; i <= clickCount; i++) {
    await surface.sendMouse({ action: "down", x, y, button: "left", buttons: 1, clickCount: i, modifiers: 0 });
    await surface.sendMouse({ action: "up", x, y, button: "left", buttons: 0, clickCount: i, modifiers: 0 });
  }
}

const KEY_CODES: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  Space: { code: "Space", keyCode: 32, text: " " },
  " ": { code: "Space", keyCode: 32, text: " " },
};

async function dispatchPressKey(surface: WebSurface, rawKey: string): Promise<void> {
  const parts = rawKey.split("+");
  const keyName = parts.pop() || rawKey;
  let modifiers = 0;
  for (const mod of parts) {
    const m = mod.toLowerCase();
    if (m === "alt") modifiers |= 1;
    else if (m === "control" || m === "ctrl") modifiers |= 2;
    else if (m === "meta" || m === "command" || m === "cmd") modifiers |= 4;
    else if (m === "shift") modifiers |= 8;
  }
  const known = KEY_CODES[keyName];
  const key = keyName === "Space" ? " " : keyName;
  const code = known?.code ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key);
  const keyCode = known?.keyCode ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
  const text = modifiers === 0 ? (known?.text ?? (key.length === 1 ? key : undefined)) : undefined;

  await surface.sendKey({ action: "down", key, code, keyCode, text, modifiers });
  await surface.sendKey({ action: "up", key, code, keyCode, modifiers });
}
