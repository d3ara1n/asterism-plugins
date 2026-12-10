export const CURSOR_BINDING = "__asterismBrowserCursor";
export const IME_BINDING = "__asterismBrowserIme";

/**
 * Self-contained init script injected into every page to report:
 * 1. Effective CSS cursor under the pointer (only when it changes, coalesced per rAF).
 * 2. Focused editable element / caret bounding rect so the host can place the IME box accurately.
 *
 * Uses CDP Runtime.addBinding callbacks (non-intrusive, works under strict page CSP).
 */
export const PAGE_INTERACTION_SCRIPT = `(() => {
  if (globalThis.__asterismInteractionInstalled) return;
  globalThis.__asterismInteractionInstalled = true;

  const CURSOR_FN = ${JSON.stringify(CURSOR_BINDING)};
  const IME_FN = ${JSON.stringify(IME_BINDING)};

  let lastCursor = "";
  let pendingCursorEvent = null;
  let cursorRaf = 0;

  function emitCursor(cursor) {
    const next = cursor || "default";
    if (next === lastCursor) return;
    lastCursor = next;
    const fn = globalThis[CURSOR_FN];
    if (typeof fn === "function") {
      try { fn(next); } catch {}
    }
  }

  function resolveCursor(target) {
    const el = target instanceof Element ? target : target?.parentElement;
    if (!el) return "default";
    try {
      const style = getComputedStyle(el);
      const raw = style.cursor || "auto";
      if (raw !== "auto") return raw;
      if (el.closest("a[href]")) return "pointer";
      if (el.isContentEditable) return "text";
      const tag = el.tagName;
      if (tag === "TEXTAREA") return "text";
      if (tag === "INPUT") {
        const t = (el.getAttribute("type") || "text").toLowerCase();
        if (!["button", "submit", "reset", "checkbox", "radio", "range", "color", "file", "image"].includes(t)) {
          return "text";
        }
      }
      return "default";
    } catch {
      return "default";
    }
  }

  function flushCursor() {
    cursorRaf = 0;
    const ev = pendingCursorEvent;
    pendingCursorEvent = null;
    if (!ev) return;
    const hit = document.elementFromPoint(ev.x, ev.y) || ev.target;
    emitCursor(resolveCursor(hit));
  }

  const onPointer = event => {
    pendingCursorEvent = { x: event.clientX, y: event.clientY, target: event.target };
    if (!cursorRaf) cursorRaf = requestAnimationFrame(flushCursor);
  };

  window.addEventListener("mousemove", onPointer, { capture: true, passive: true });
  window.addEventListener("mouseover", onPointer, { capture: true, passive: true });
  window.addEventListener("mousedown", onPointer, { capture: true, passive: true });

  // --- IME anchor tracking ---
  let lastImeKey = "";
  let imeRaf = 0;

  function isEditable(el) {
    if (!(el instanceof Element)) return false;
    if (el.isContentEditable) return true;
    if (el.tagName === "TEXTAREA") return !el.disabled && !el.readOnly;
    if (el.tagName === "INPUT") {
      if (el.disabled || el.readOnly) return false;
      const t = (el.getAttribute("type") || "text").toLowerCase();
      return !["button", "submit", "reset", "checkbox", "radio", "range", "color", "file", "image", "hidden"].includes(t);
    }
    return false;
  }

  function computeImeAnchor() {
    const el = document.activeElement;
    if (!isEditable(el)) {
      return { active: false, x: 0, y: 0, width: 0, height: 0 };
    }
    let rect = null;
    try {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && el.isContentEditable) {
        const range = sel.getRangeAt(0).cloneRange();
        range.collapse(false);
        const rects = range.getClientRects();
        if (rects.length > 0 && rects[0].height > 0) {
          rect = rects[0];
        }
      }
    } catch {}
    if (!rect) {
      rect = el.getBoundingClientRect();
    }
    return {
      active: true,
      x: Math.max(0, Math.round(rect.left)),
      y: Math.max(0, Math.round(rect.top)),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(16, Math.round(Math.min(rect.height || 20, 40))),
    };
  }

  function flushIme() {
    imeRaf = 0;
    const anchor = computeImeAnchor();
    const key = anchor.active ? anchor.x + "," + anchor.y + "," + anchor.width + "," + anchor.height : "0";
    if (key === lastImeKey) return;
    lastImeKey = key;
    const fn = globalThis[IME_FN];
    if (typeof fn === "function") {
      try { fn(JSON.stringify(anchor)); } catch {}
    }
  }

  function scheduleIme() {
    if (!imeRaf) imeRaf = requestAnimationFrame(flushIme);
  }

  window.addEventListener("focusin", scheduleIme, { capture: true, passive: true });
  window.addEventListener("focusout", scheduleIme, { capture: true, passive: true });
  window.addEventListener("input", scheduleIme, { capture: true, passive: true });
  window.addEventListener("scroll", scheduleIme, { capture: true, passive: true });
  document.addEventListener("selectionchange", scheduleIme, { passive: true });
})();`;
