import type { Json } from "@asterism-app/sdk/contracts";
import type { WebSurface } from "@asterism-app/sdk/runtime";
import type { z } from "zod";
import type { browserActArgsSchema, browserWaitTargetSchema } from "./contract.ts";
import { buildEvalWrapper, REF_STORE_KEY } from "./snapshot.ts";
import { BrowserError } from "./singleton.ts";

interface CdpEvalResult {
  result?: { objectId?: string; value?: unknown; description?: string; subtype?: string };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

export interface NetworkIdleSnapshot {
  readonly inFlight: number;
  readonly lastActivityAt: number;
}

export interface WaitRequestMatcher {
  (predicate: (entry: { url: string; status: number | null; ok: boolean | null; error: string | null }) => boolean, timeoutMs: number, signal: AbortSignal): Promise<{ url: string; status: number | null }>;
}

const TRANSIENT_CDP_ERRORS = [
  "Execution context was destroyed",
  "Cannot find context with specified id",
  "Inspected target navigated or closed",
];

function isTransientEvalError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return TRANSIENT_CDP_ERRORS.some(needle => msg.includes(needle));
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

/** Evaluate a user/model JS snippet (expression or multi-statement body) on a Host WebSurface via CDP. */
export async function evalUserScriptOnSurface(surface: WebSurface, source: string): Promise<string> {
  const wrapped = buildEvalWrapper(source);
  const value = await evalOnSurface<string>(surface, wrapped);
  return String(value);
}

/** Compute modifier bitmask from browser_act modifiers list. */
export function modifiersMask(modifiers?: readonly ("Alt" | "Control" | "Meta" | "Shift")[]): number {
  if (!modifiers?.length) return 0;
  let mask = 0;
  for (const mod of modifiers) {
    if (mod === "Alt") mask |= 1;
    else if (mod === "Control") mask |= 2;
    else if (mod === "Meta") mask |= 4;
    else if (mod === "Shift") mask |= 8;
  }
  return mask;
}

/** Resolve an element by snapshot ref or CSS selector on a Host WebSurface and perform an interaction. */
export async function actOnSurface(
  surface: WebSurface,
  args: z.infer<typeof browserActArgsSchema>,
  viewport: { width: number; height: number },
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const button = args.button ?? "left";
  const modifiers = modifiersMask(args.modifiers);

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
      const target = await locateSurfaceTarget(surface, args.ref, args.selector, { checkClickable: false }, signal);
      x = Math.round(target.x + target.width / 2);
      y = Math.round(target.y + target.height / 2);
    }
    await surface.sendMouse({ action: "move", x, y, buttons: 0, clickCount: 0, modifiers: 0 });
    await surface.sendMouse({ action: "wheel", x, y, deltaX: dx, deltaY: dy, modifiers: 0 });
    return;
  }

  if (args.action === "drag") {
    const from = (args.ref || args.selector)
      ? await locateSurfaceTarget(surface, args.ref, args.selector, { checkClickable: true }, signal)
      : (args.x !== undefined && args.y !== undefined ? { x: args.x, y: args.y, width: 0, height: 0 } : null);
    if (!from) throw new BrowserError("invalid_argument", "Provide ref, selector, or (x, y) as drag start.");
    const to = (args.toRef || args.toSelector)
      ? await locateSurfaceTarget(surface, args.toRef, args.toSelector, { checkClickable: false }, signal)
      : (args.toX !== undefined && args.toY !== undefined ? { x: args.toX, y: args.toY, width: 0, height: 0 } : null);
    if (!to) throw new BrowserError("invalid_argument", "Provide toRef, toSelector, or (toX, toY) as drag destination.");

    const sx = Math.round(from.x + from.width / 2);
    const sy = Math.round(from.y + from.height / 2);
    const ex = Math.round(to.x + to.width / 2);
    const ey = Math.round(to.y + to.height / 2);

    await surface.sendMouse({ action: "move", x: sx, y: sy, buttons: 0, clickCount: 0, modifiers: 0 });
    await surface.sendMouse({ action: "down", x: sx, y: sy, button: "left", buttons: 1, clickCount: 1, modifiers: 0 });
    const steps = 8;
    for (let i = 1; i <= steps; i++) {
      const mx = Math.round(sx + ((ex - sx) * i) / steps);
      const my = Math.round(sy + ((ey - sy) * i) / steps);
      await surface.sendMouse({ action: "move", x: mx, y: my, button: "left", buttons: 1, clickCount: 0, modifiers: 0 });
    }
    await surface.sendMouse({ action: "up", x: ex, y: ey, button: "left", buttons: 0, clickCount: 1, modifiers: 0 });
    return;
  }

  if (args.action === "upload") {
    if (!args.files?.length) throw new BrowserError("invalid_argument", "Provide args.files for upload.");
    if (!args.ref && !args.selector) throw new BrowserError("invalid_argument", "Action upload requires ref or selector.");
    await uploadFilesOnSurface(surface, args.ref, args.selector, args.files);
    return;
  }

  if (!args.ref && !args.selector && args.x !== undefined && args.y !== undefined) {
    const x = Math.round(args.x);
    const y = Math.round(args.y);
    if (args.action === "hover") {
      await surface.sendMouse({ action: "move", x, y, buttons: 0, clickCount: 0, modifiers });
      return;
    }
    if (args.action === "click" || args.action === "dblclick") {
      await clickPoint(surface, x, y, args.action === "dblclick" ? 2 : 1, button, modifiers);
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
      const box = await locateSurfaceTarget(
        surface,
        args.ref,
        args.selector,
        { checkClickable: args.action !== "hover" },
        signal,
      );
      const x = Math.round(box.x + box.width / 2);
      const y = Math.round(box.y + box.height / 2);
      if (args.action === "hover") {
        await surface.sendMouse({ action: "move", x, y, buttons: 0, clickCount: 0, modifiers });
      } else {
        await clickPoint(surface, x, y, args.action === "dblclick" ? 2 : 1, button, modifiers);
      }
      return;
    }
    case "fill": {
      if (args.text === undefined) throw new BrowserError("invalid_argument", "Provide args.text for fill.");
      const box = await locateSurfaceTarget(surface, args.ref, args.selector, { checkClickable: true }, signal);
      await clickPoint(surface, Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2), 1, "left", 0);
      await focusSurfaceTarget(surface, args.ref, args.selector);
      // Clear existing content reliably across inputs, textareas, and contenteditable elements.
      const clearedViaSelection = await evalOnSurface<boolean>(surface, buildResolveScript(args.ref, args.selector, `
        if (el.disabled || el.readOnly) throw new Error("Target element is disabled or read-only.");
        if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
          el.focus();
          if (typeof el.select === "function") el.select();
          return true;
        }
        if (el.isContentEditable) {
          el.focus();
          const sel = (el.ownerDocument.defaultView || window).getSelection();
          const range = el.ownerDocument.createRange();
          range.selectNodeContents(el);
          sel?.removeAllRanges();
          sel?.addRange(range);
          return true;
        }
        return false;
      `));
      if (!clearedViaSelection) {
        await surface.edit("selectAll");
      }
      await surface.sendKey({ action: "down", key: "Backspace", code: "Backspace", keyCode: 8, modifiers: 0 });
      await surface.sendKey({ action: "up", key: "Backspace", code: "Backspace", keyCode: 8, modifiers: 0 });
      if (args.text) {
        await surface.sendKey({ action: "insert", text: args.text });
      }
      return;
    }
    case "type": {
      if (args.text === undefined) throw new BrowserError("invalid_argument", "Provide args.text for type.");
      const box = await locateSurfaceTarget(surface, args.ref, args.selector, { checkClickable: true }, signal);
      await clickPoint(surface, Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2), 1, "left", 0);
      await focusSurfaceTarget(surface, args.ref, args.selector);
      if (args.text) {
        await surface.sendKey({ action: "insert", text: args.text });
      }
      return;
    }
    case "select": {
      if (args.value === undefined) throw new BrowserError("invalid_argument", "Provide args.value for select.");
      const ok = await evalOnSurface<boolean>(surface, buildResolveScript(args.ref, args.selector, `
        if (el.tagName !== "SELECT") throw new Error("Target element is not a <select>.");
        if (el.disabled) throw new Error("Target <select> is disabled.");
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
      const box = await locateSurfaceTarget(surface, args.ref, args.selector, { checkClickable: true }, signal);
      const already = await evalOnSurface<boolean>(surface, buildResolveScript(args.ref, args.selector, `
        const checked = "checked" in el ? Boolean(el.checked) : el.getAttribute("aria-checked") === "true";
        return checked === ${wantChecked ? "true" : "false"};
      `));
      if (!already) {
        await clickPoint(surface, Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2), 1, "left", 0);
      }
      return;
    }
  }
}

/** Capture a cropped PNG of a specific element on a Host WebSurface. */
export async function screenshotElementOnSurface(
  surface: WebSurface,
  ref: string | undefined,
  selector: string | undefined,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const box = await locateSurfaceTarget(surface, ref, selector, { checkClickable: false }, signal);
  return surface.screenshot({
    clip: {
      x: Math.max(0, box.x),
      y: Math.max(0, box.y),
      width: Math.max(1, box.width),
      height: Math.max(1, box.height),
      scale: 1,
    },
  });
}

const NETWORK_IDLE_QUIET_MS = 500;

/** Poll a wait condition on a Host WebSurface until satisfied, aborted, or timed out. */
export async function waitOnSurface(
  surface: WebSurface,
  target: z.infer<typeof browserWaitTargetSchema>,
  timeoutMs: number,
  signal: AbortSignal,
  getNetworkIdle: () => NetworkIdleSnapshot,
  waitForRequest: WaitRequestMatcher,
): Promise<string> {
  if (target?.requestUrl) {
    const expectedUrl = target.requestUrl;
    const expectedStatus = target.requestStatus;
    const hit = await waitForRequest(
      entry => entry.url.includes(expectedUrl) && (expectedStatus === undefined || entry.status === expectedStatus),
      timeoutMs,
      signal,
    );
    return `request:${expectedUrl}${hit.status !== null ? ` (${hit.status})` : ""}`;
  }

  const deadline = Date.now() + timeoutMs;
  const check = async (): Promise<string | null> => {
    try {
      if (!target || (!target.selector && !target.text && !target.url && !target.expression)) {
        const loadState = target?.loadState ?? "networkidle";
        const ready = await evalOnSurface<string>(surface, "document.readyState");
        if (loadState === "domcontentloaded") {
          return ready === "interactive" || ready === "complete" ? "loadState:domcontentloaded" : null;
        }
        if (loadState === "load") {
          return ready === "complete" ? "loadState:load" : null;
        }
        if (ready !== "complete") return null;
        const net = getNetworkIdle();
        if (net.inFlight === 0 && Date.now() - net.lastActivityAt >= NETWORK_IDLE_QUIET_MS) {
          return "loadState:networkidle";
        }
        return null;
      }
      if (target.expression) {
        const wrapped = buildEvalWrapper(target.expression);
        const truthy = await evalOnSurface<boolean>(surface, `(async () => {
          const raw = await ${wrapped};
          if (raw === "undefined" || raw === "null" || raw === "false" || raw === "0" || raw === '""') return false;
          return true;
        })()`);
        return truthy ? `expression:${target.expression.slice(0, 60)}` : null;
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
          const needle = ${JSON.stringify(target.text)};
          function hasText(doc) {
            if ((doc.body?.innerText || "").includes(needle)) return true;
            for (const frame of doc.querySelectorAll("iframe")) {
              try {
                if (frame.contentDocument && hasText(frame.contentDocument)) return true;
              } catch {}
            }
            return false;
          }
          const has = hasText(document);
          return ${desired === "hidden" || desired === "detached" ? "!has" : "has"};
        })()`);
        return matched ? `text:${target.text} (${desired})` : null;
      }
      return null;
    } catch (error) {
      // Page navigation in progress can destroy execution context transiently; keep polling until settled.
      if (isTransientEvalError(error)) return null;
      throw error;
    }
  };

  while (true) {
    signal.throwIfAborted();
    const matched = await check();
    if (matched) return matched;
    if (Date.now() >= deadline) {
      throw new BrowserError("timeout", `Timed out after ${timeoutMs}ms waiting for page condition.`);
    }
    await sleepAbortable(100, signal);
  }
}

async function uploadFilesOnSurface(
  surface: WebSurface,
  ref: string | undefined,
  selector: string | undefined,
  files: readonly string[],
): Promise<void> {
  await surface.cdp("DOM.enable").catch(() => {});
  const evalExpr = buildResolveScript(ref, selector, `
    if (el.tagName !== "INPUT" || (el.getAttribute("type") || "").toLowerCase() !== "file") {
      throw new Error("Target element is not an <input type=\\"file\\">.");
    }
    return el;
  `);
  const evaluated = await surface.cdp<Json>("Runtime.evaluate", {
    expression: evalExpr,
    returnByValue: false,
  }) as unknown as CdpEvalResult;
  if (evaluated?.exceptionDetails) {
    const msg = evaluated.exceptionDetails.exception?.description || evaluated.exceptionDetails.text || "Could not locate file input.";
    if (msg.includes("STALE_REF:")) {
      throw new BrowserError("stale_ref", `Element ref "${ref}" is not available or detached. Call read to obtain fresh refs.`);
    }
    throw new BrowserError("action_failed", msg);
  }
  const objectId = evaluated?.result?.objectId;
  if (!objectId) {
    throw new BrowserError("action_failed", "Could not acquire DOM handle for file input.");
  }
  try {
    const node = await surface.cdp<{ nodeId?: number }>("DOM.requestNode", { objectId });
    if (!node?.nodeId) {
      throw new BrowserError("action_failed", "Could not resolve DOM nodeId for file input.");
    }
    await surface.cdp("DOM.setFileInputFiles", {
      nodeId: node.nodeId,
      files: [...files],
    });
  } finally {
    await surface.cdp("Runtime.releaseObject", { objectId }).catch(() => {});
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

interface LocatedBox {
  x: number;
  y: number;
  width: number;
  height: number;
  disabled: boolean;
  visible: boolean;
  coveredBy: string | null;
}

async function locateSurfaceTarget(
  surface: WebSurface,
  ref: string | undefined,
  selector: string | undefined,
  options: { checkClickable: boolean },
  signal: AbortSignal,
): Promise<{ x: number; y: number; width: number; height: number }> {
  const deadline = Date.now() + (ref ? 600 : 2_000);
  let lastProblem: string | null = null;

  while (true) {
    signal.throwIfAborted();
    try {
      const box = await evalOnSurface<LocatedBox>(
        surface,
        buildResolveScript(ref, selector, `
          el.scrollIntoView({ block: "center", inline: "center" });
          const doc = el.ownerDocument || document;
          const win = doc.defaultView || window;
          const style = win.getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          const visible = style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0" && rect.width > 0 && rect.height > 0;
          const disabled = Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true";
          let coveredBy = null;
          if (visible) {
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            if (cx >= 0 && cy >= 0 && cx <= win.innerWidth && cy <= win.innerHeight) {
              const hit = doc.elementFromPoint(cx, cy);
              if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
                const cid = hit.id ? "#" + hit.id : "";
                const ccls = typeof hit.className === "string" && hit.className.trim()
                  ? "." + hit.className.trim().split(/\\s+/).slice(0, 2).join(".")
                  : "";
                coveredBy = "<" + hit.tagName.toLowerCase() + cid + ccls + ">";
              }
            }
          }
          let offsetX = 0, offsetY = 0;
          let curWin = win;
          while (curWin && curWin !== window && curWin.frameElement) {
            const fr = curWin.frameElement.getBoundingClientRect();
            offsetX += fr.left;
            offsetY += fr.top;
            curWin = curWin.parent;
          }
          return {
            x: rect.left + offsetX,
            y: rect.top + offsetY,
            width: rect.width,
            height: rect.height,
            disabled,
            visible,
            coveredBy,
          };
        `),
      );

      if (!box.visible) {
        lastProblem = `Target element (${ref ?? selector}) is not visible or has zero size.`;
      } else if (options.checkClickable && box.disabled) {
        throw new BrowserError("action_failed", `Target element (${ref ?? selector}) is disabled.`);
      } else if (options.checkClickable && box.coveredBy) {
        lastProblem = `Target element (${ref ?? selector}) is covered by ${box.coveredBy} at its center.`;
      } else {
        return { x: box.x, y: box.y, width: box.width, height: box.height };
      }
    } catch (error) {
      if (error instanceof BrowserError && error.code === "action_failed" && error.message.includes("disabled")) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("STALE_REF:")) {
        throw new BrowserError("stale_ref", `Element ref "${ref}" is not available or detached. Call read to obtain fresh refs.`);
      }
      lastProblem = message;
    }

    if (Date.now() >= deadline) {
      throw new BrowserError("action_failed", lastProblem ?? `Could not locate target (${ref ?? selector}).`);
    }
    await sleepAbortable(100, signal);
  }
}

async function focusSurfaceTarget(surface: WebSurface, ref: string | undefined, selector: string | undefined): Promise<void> {
  try {
    await evalOnSurface(surface, buildResolveScript(ref, selector, `
      if (typeof el.focus === "function") el.focus();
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

async function clickPoint(
  surface: WebSurface,
  x: number,
  y: number,
  clickCount: number,
  button: "left" | "middle" | "right",
  modifiers: number,
): Promise<void> {
  const buttons = button === "right" ? 2 : button === "middle" ? 4 : 1;
  await surface.sendMouse({ action: "move", x, y, buttons: 0, clickCount: 0, modifiers });
  for (let i = 1; i <= clickCount; i++) {
    await surface.sendMouse({ action: "down", x, y, button, buttons, clickCount: i, modifiers });
    await surface.sendMouse({ action: "up", x, y, button, buttons: 0, clickCount: i, modifiers });
  }
}

const KEY_CODES: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  Insert: { code: "Insert", keyCode: 45 },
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
  F1: { code: "F1", keyCode: 112 },
  F2: { code: "F2", keyCode: 113 },
  F3: { code: "F3", keyCode: 114 },
  F4: { code: "F4", keyCode: 115 },
  F5: { code: "F5", keyCode: 116 },
  F6: { code: "F6", keyCode: 117 },
  F7: { code: "F7", keyCode: 118 },
  F8: { code: "F8", keyCode: 119 },
  F9: { code: "F9", keyCode: 120 },
  F10: { code: "F10", keyCode: 121 },
  F11: { code: "F11", keyCode: 122 },
  F12: { code: "F12", keyCode: 123 },
};

async function dispatchPressKey(surface: WebSurface, rawKey: string): Promise<void> {
  const parts = rawKey.split("+");
  const keyName = parts.pop() || rawKey;
  let modifiers = 0;
  let hasPrimary = false;
  let hasShift = false;
  for (const mod of parts) {
    const m = mod.toLowerCase();
    if (m === "alt") modifiers |= 1;
    else if (m === "control" || m === "ctrl") { modifiers |= 2; hasPrimary = true; }
    else if (m === "meta" || m === "command" || m === "cmd") { modifiers |= 4; hasPrimary = true; }
    else if (m === "controlormeta") { modifiers |= process.platform === "darwin" ? 4 : 2; hasPrimary = true; }
    else if (m === "shift") { modifiers |= 8; hasShift = true; }
  }

  // Handle common editing shortcuts through WebSurface.edit so macOS Meta isolation doesn't drop them.
  if (hasPrimary && (modifiers & 1) === 0) {
    const lower = keyName.toLowerCase();
    if (lower === "a" && !hasShift) { await surface.edit("selectAll"); return; }
    if (lower === "c" && !hasShift) { await surface.edit("copy"); return; }
    if (lower === "x" && !hasShift) { await surface.edit("cut"); return; }
    if (lower === "v" && !hasShift) { await surface.edit("paste"); return; }
    if (lower === "z") { await surface.edit(hasShift ? "redo" : "undo"); return; }
    if (lower === "y" && !hasShift) { await surface.edit("redo"); return; }
  }

  const known = KEY_CODES[keyName];
  const key = keyName === "Space" ? " " : keyName;
  const isDigit = key.length === 1 && key >= "0" && key <= "9";
  const isLetter = key.length === 1 && /[a-zA-Z]/.test(key);
  const code = known?.code ?? (isDigit ? `Digit${key}` : isLetter ? `Key${key.toUpperCase()}` : key);
  const keyCode = known?.keyCode ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
  const text = (modifiers & ~8) === 0 ? (known?.text ?? (key.length === 1 ? key : undefined)) : undefined;

  await surface.sendKey({ action: "down", key, code, keyCode, text, modifiers });
  await surface.sendKey({ action: "up", key, code, keyCode, modifiers });
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new BrowserError("cancelled", "The browser operation was cancelled."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
