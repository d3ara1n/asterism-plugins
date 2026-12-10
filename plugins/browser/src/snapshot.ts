import type { ConsoleEntry, NetworkDetail, NetworkEntry } from "./contract.ts";

export interface SnapshotNode {
  depth: number;
  role: string;
  name: string;
  ref?: string;
  value?: string;
  href?: string;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  placeholder?: string;
}

export interface FormattedText {
  content: string;
  truncated: boolean;
}

export interface FormattedList extends FormattedText {
  totalCount: number;
  lastId: number;
}

export interface DomInspectData {
  tag: string;
  id: string;
  className: string;
  role: string;
  rect: { x: number; y: number; width: number; height: number };
  inViewport: boolean;
  visible: boolean;
  disabled: boolean;
  overflow: { scrollWidth: number; clientWidth: number; scrollHeight: number; clientHeight: number };
  hitTest: string;
  styles?: Record<string, string>;
  html: string;
  htmlTruncated: boolean;
}

const DEFAULT_MAX_CHARS = 24_000;

function quote(value: string, maxLen = 120): string {
  const compact = value.replace(/\s+/g, " ").trim();
  const clipped = compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
  return JSON.stringify(clipped);
}

/** Format extracted semantic nodes into an indented, token-efficient outline with [eN] refs. */
export function formatSnapshot(nodes: readonly SnapshotNode[], maxChars = DEFAULT_MAX_CHARS): FormattedText {
  const lines: string[] = [];
  let length = 0;
  let truncated = false;
  for (const node of nodes) {
    const indent = "  ".repeat(Math.min(node.depth, 10));
    const parts: string[] = [];
    if (node.ref) parts.push(`[${node.ref}]`);
    parts.push(node.role);
    if (node.name) parts.push(quote(node.name, 140));
    if (node.value !== undefined && node.value !== "") parts.push(`value=${quote(node.value, 80)}`);
    if (node.placeholder && !node.name && !node.value) parts.push(`placeholder=${quote(node.placeholder, 60)}`);
    if (node.href) parts.push(`href=${quote(node.href, 100)}`);
    if (node.checked === true) parts.push("checked");
    if (node.disabled === true) parts.push("disabled");
    if (node.expanded !== undefined) parts.push(node.expanded ? "expanded" : "collapsed");
    if (node.selected === true) parts.push("selected");
    const line = `${indent}- ${parts.join(" ")}`;
    if (length + line.length + 1 > maxChars) {
      truncated = true;
      break;
    }
    lines.push(line);
    length += line.length + 1;
  }
  return { content: lines.join("\n"), truncated };
}

/** Clip plain text cleanly to a character budget. */
export function clipText(text: string, maxChars = DEFAULT_MAX_CHARS): FormattedText {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (normalized.length <= maxChars) return { content: normalized, truncated: false };
  return { content: normalized.slice(0, maxChars), truncated: true };
}

/** Format buffered console entries with optional error, incremental sinceId, and substring filters. */
export function formatConsoleLogs(
  entries: readonly ConsoleEntry[],
  options: { onlyErrors?: boolean; sinceId?: number; filter?: string; limit?: number } = {},
): FormattedList {
  const needle = options.filter?.trim().toLowerCase();
  const filtered = entries.filter(entry => {
    if (options.sinceId !== undefined && entry.id <= options.sinceId) return false;
    if (options.onlyErrors && entry.level !== "error" && entry.level !== "warning" && entry.level !== "pageerror") return false;
    if (needle) {
      const hay = `${entry.level} ${entry.text} ${entry.location ?? ""}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
  const limit = options.limit ?? 80;
  const truncated = filtered.length > limit;
  const slice = filtered.slice(-limit);
  const lines = slice.map(entry => {
    const time = new Date(entry.timestamp).toISOString().slice(11, 23);
    const loc = entry.location ? ` (${entry.location})` : "";
    return `[#${entry.id} ${time}] ${entry.level.toUpperCase()}: ${entry.text}${loc}`;
  });
  const lastId = slice.at(-1)?.id ?? entries.at(-1)?.id ?? 0;
  return { content: lines.join("\n"), truncated, totalCount: filtered.length, lastId };
}

/** Format buffered network entries with optional error, incremental sinceId, resourceType, and URL filters. */
export function formatNetworkLogs(
  entries: readonly NetworkEntry[],
  options: { onlyErrors?: boolean; sinceId?: number; resourceType?: string; filter?: string; limit?: number } = {},
): FormattedList {
  const typeNeedle = options.resourceType?.trim().toLowerCase();
  const needle = options.filter?.trim().toLowerCase();
  const filtered = entries.filter(entry => {
    if (options.sinceId !== undefined && entry.id <= options.sinceId) return false;
    if (options.onlyErrors && (entry.error === null || entry.error === "net::ERR_ABORTED") && (entry.status === null || entry.status < 400)) return false;
    if (typeNeedle && entry.resourceType.toLowerCase() !== typeNeedle) return false;
    if (needle) {
      const hay = `${entry.method} ${entry.status ?? ""} ${entry.resourceType} ${entry.url} ${entry.error ?? ""}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
  const limit = options.limit ?? 80;
  const truncated = filtered.length > limit;
  const slice = filtered.slice(-limit);
  const lines = slice.map(entry => {
    const status = entry.error
      ? `FAILED(${entry.error})`
      : entry.status !== null
        ? String(entry.status)
        : "PENDING";
    const dur = entry.durationMs !== null ? ` ${entry.durationMs}ms` : "";
    return `[#${entry.id}] ${entry.method} ${status} [${entry.resourceType}]${dur} ${entry.url}`;
  });
  const lastId = slice.at(-1)?.id ?? entries.at(-1)?.id ?? 0;
  return { content: lines.join("\n"), truncated, totalCount: filtered.length, lastId };
}

/** Format one detailed network entry (headers, payload, response body) for model reading. */
export function formatNetworkDetail(detail: NetworkDetail, maxChars = DEFAULT_MAX_CHARS): FormattedText {
  const status = detail.error
    ? `FAILED (${detail.error})`
    : detail.status !== null
      ? `${detail.status}${detail.statusText ? ` ${detail.statusText}` : ""}`
      : "PENDING";
  const sections: string[] = [
    `Request #${detail.id}: ${detail.method} ${detail.url}`,
    `Status: ${status} | Type: ${detail.resourceType}${detail.mimeType ? ` | MIME: ${detail.mimeType}` : ""}${detail.durationMs !== null ? ` | Duration: ${detail.durationMs}ms` : ""}`,
  ];
  const reqHeaders = Object.entries(detail.requestHeaders);
  if (reqHeaders.length > 0) {
    sections.push(`--- Request Headers ---\n${reqHeaders.map(([k, v]) => `${k}: ${v}`).join("\n")}`);
  }
  if (detail.requestBody) {
    sections.push(`--- Request Body ---\n${detail.requestBody}`);
  }
  const resHeaders = Object.entries(detail.responseHeaders);
  if (resHeaders.length > 0) {
    sections.push(`--- Response Headers ---\n${resHeaders.map(([k, v]) => `${k}: ${v}`).join("\n")}`);
  }
  if (detail.responseBody !== null) {
    sections.push(`--- Response Body${detail.bodyTruncated ? " (truncated)" : ""} ---\n${detail.responseBody || "(empty)"}`);
  }
  const clipped = clipText(sections.join("\n\n"), maxChars);
  return { content: clipped.content, truncated: clipped.truncated || detail.bodyTruncated };
}

/** Format structured DOM diagnostic inspection output for model reading. */
export function formatDomInspect(info: DomInspectData, maxChars = DEFAULT_MAX_CHARS): FormattedText {
  const ident = [
    info.tag,
    info.id ? `#${info.id}` : "",
    info.className ? `.${info.className.trim().split(/\s+/).slice(0, 4).join(".")}` : "",
  ].join("");
  const lines: string[] = [
    `Element: <${ident}>${info.role ? ` (role=${info.role})` : ""}`,
    `Rect: x=${info.rect.x}, y=${info.rect.y}, width=${info.rect.width}, height=${info.rect.height}`,
    `State: visible=${info.visible}, inViewport=${info.inViewport}, disabled=${info.disabled}, hitTest=${info.hitTest}`,
    `Box: client=${info.overflow.clientWidth}x${info.overflow.clientHeight}, scroll=${info.overflow.scrollWidth}x${info.overflow.scrollHeight}`,
  ];
  if (info.styles && Object.keys(info.styles).length > 0) {
    const styleLines = Object.entries(info.styles).map(([k, v]) => `  ${k}: ${v}`);
    lines.push(`Computed Styles:\n${styleLines.join("\n")}`);
  }
  lines.push(`HTML${info.htmlTruncated ? " (truncated)" : ""}:\n${info.html}`);
  const clipped = clipText(lines.join("\n"), maxChars);
  return { content: clipped.content, truncated: clipped.truncated || info.htmlTruncated };
}

export interface CdpRemoteObject {
  type?: string;
  subtype?: string;
  value?: unknown;
  description?: string;
  preview?: {
    type?: string;
    subtype?: string;
    overflow?: boolean;
    properties?: Array<{ name?: string; type?: string; value?: string; subtype?: string }>;
  };
}

/** Format a CDP Runtime.RemoteObject into readable console text (including shallow object/array previews). */
export function formatCdpRemoteObject(item: CdpRemoteObject): string {
  if (item.value !== undefined) {
    return typeof item.value === "string" ? item.value : JSON.stringify(item.value);
  }
  if (item.subtype === "null") return "null";
  if (item.type === "undefined") return "undefined";
  if (item.preview?.properties && item.preview.properties.length > 0) {
    const isArray = item.preview.subtype === "array" || item.subtype === "array";
    const props = item.preview.properties.map(prop => {
      const val = prop.type === "string" ? JSON.stringify(prop.value ?? "") : (prop.value ?? prop.type ?? "");
      return isArray ? val : `${prop.name}: ${val}`;
    });
    if (item.preview.overflow) props.push("…");
    return isArray ? `[${props.join(", ")}]` : `{${props.join(", ")}}`;
  }
  return item.description ?? item.type ?? "";
}

/**
 * Wrap a user/model JavaScript snippet into an async IIFE for CDP Runtime.evaluate.
 * Accepts both single expressions (e.g. `{ a: 1 }`, `document.title`) and multi-statement
 * bodies (e.g. `const x = 1; return x;`) without using `new Function` inside the target page.
 */
export function buildEvalWrapper(source: string): string {
  const trimmed = source.trim();
  let mode: "expression" | "body" = "expression";
  try {
    // Parse-only check in the trusted plugin runtime (never executed here).
    new Function(`return (async () => (\n${trimmed}\n))()`);
    mode = "expression";
  } catch {
    try {
      new Function(`return (async () => {\n${trimmed}\n})()`);
      mode = "body";
    } catch {
      // Fall back to expression wrapper so Chromium reports the original syntax error.
      mode = "expression";
    }
  }
  const inner = mode === "expression"
    ? `(async () => (\n${trimmed}\n))()`
    : `(async () => {\n${trimmed}\n})()`;
  return `(async () => {
    const out = await ${inner};
    if (out === undefined) return "undefined";
    try { return JSON.stringify(out, null, 2); } catch { return String(out); }
  })()`;
}

export const REF_STORE_KEY = "__asterismBrowserRefs";
export const TRANSIENT_REF_ATTR = "data-asterism-target-ref";

/**
 * Build a self-contained browser-context script that extracts a structured semantic/ARIA outline
 * and assigns [eN] refs stored in a non-intrusive page-scoped WeakRef map (without mutating DOM).
 * Traverses Shadow DOM (including slotted light DOM) and same-origin iframes.
 */
export function buildExtractSnapshotScript(options?: { ref?: string; selector?: string }): string {
  const scopeRef = options?.ref ? JSON.stringify(options.ref) : "null";
  const scopeSelector = options?.selector ? JSON.stringify(options.selector) : "null";
  return `(() => {
  const STORE = ${JSON.stringify(REF_STORE_KEY)};
  const prevRefs = globalThis[STORE] instanceof Map ? globalThis[STORE] : null;
  const scopeRef = ${scopeRef};
  const scopeSelector = ${scopeSelector};

  let rootEl = document.body;
  if (scopeRef) {
    const found = prevRefs ? prevRefs.get(scopeRef)?.deref() : null;
    if (!found || !found.isConnected) throw new Error(${JSON.stringify(`STALE_REF:${options?.ref ?? ""}`)});
    rootEl = found;
  } else if (scopeSelector) {
    const found = document.querySelector(scopeSelector);
    if (!found) throw new Error(${JSON.stringify(`Selector not found: ${options?.selector ?? ""}`)});
    rootEl = found;
  }

  const refs = new Map();
  globalThis[STORE] = refs;
  let counter = 0;
  const MAX_NODES = 600;
  const nodes = [];
  const visited = new WeakSet();

  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "PATH", "META", "LINK", "HEAD"]);
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "textbox", "searchbox", "combobox", "listbox", "option",
    "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio",
    "slider", "spinbutton", "treeitem"
  ]);
  const LANDMARK_ROLES = new Set(["main", "navigation", "banner", "contentinfo", "complementary", "region", "dialog", "alertdialog", "form", "search"]);

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const win = el.ownerDocument?.defaultView || window;
    const style = win.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function inferRole(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.trim().toLowerCase().split(/\\s+/)[0] || "";
    const tag = el.tagName;
    if (tag === "A" && el.hasAttribute("href")) return "link";
    if (tag === "BUTTON") return "button";
    if (tag === "SELECT") return "combobox";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "INPUT") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "hidden") return "";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "submit" || type === "button" || type === "reset") return "button";
      if (type === "search") return "searchbox";
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      return "textbox";
    }
    if (tag === "SUMMARY") return "button";
    if (tag === "MAIN") return "main";
    if (tag === "NAV") return "navigation";
    if (tag === "HEADER") return "banner";
    if (tag === "FOOTER") return "contentinfo";
    if (tag === "ASIDE") return "complementary";
    if (tag === "DIALOG") return "dialog";
    if (tag === "FORM") return "form";
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "IMG") return "img";
    if (el.isContentEditable) return "textbox";
    if (typeof el.onclick === "function" || el.getAttribute("onclick") || el.getAttribute("tabindex") === "0") return "button";
    return "";
  }

  function labelFor(el) {
    const doc = el.ownerDocument || document;
    const aria = el.getAttribute("aria-label");
    if (aria && aria.trim()) return aria.trim();
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy.split(/\\s+/).map(id => doc.getElementById(id)?.textContent?.trim() || "").filter(Boolean).join(" ");
      if (text) return text;
    }
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      if (el.labels && el.labels.length > 0) {
        const text = Array.from(el.labels).map(l => l.textContent?.trim() || "").filter(Boolean).join(" ");
        if (text) return text;
      }
      if ("value" in el && (el.type === "submit" || el.type === "button" || el.type === "reset") && el.value) return el.value;
    }
    if (tag === "IMG") return (el.getAttribute("alt") || "").trim();
    const title = el.getAttribute("title");
    const text = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
    return text || (title ? title.trim() : "");
  }

  function directText(el) {
    let out = "";
    for (const child of el.childNodes) {
      if (child.nodeType === 3) out += child.textContent || "";
    }
    return out.replace(/\\s+/g, " ").trim();
  }

  function childElementsOf(container) {
    const result = [];
    if (container.shadowRoot) {
      for (const c of container.shadowRoot.children) result.push(c);
    }
    for (const c of container.children || []) result.push(c);
    return result;
  }

  function visitElement(el, depth) {
    if (nodes.length >= MAX_NODES || !el || visited.has(el)) return;
    visited.add(el);
    if (SKIP_TAGS.has(el.tagName)) return;
    if (el.getAttribute("aria-hidden") === "true") return;
    if (!isVisible(el)) return;

    if (el.tagName === "IFRAME") {
      const frameLabel = el.getAttribute("title") || el.getAttribute("name") || el.getAttribute("src") || "";
      nodes.push({ depth, role: "iframe", name: frameLabel });
      try {
        const frameBody = el.contentDocument?.body;
        if (frameBody) walkChildren(frameBody, depth + 1);
      } catch {
        /* Cross-origin iframe cannot be traversed. */
      }
      return;
    }

    const role = inferRole(el);
    const interactive = INTERACTIVE_ROLES.has(role);
    const semantic = interactive || LANDMARK_ROLES.has(role) || role === "heading" || role === "img";

    if (semantic) {
      const node = { depth, role, name: labelFor(el) };
      if (interactive) {
        const ref = "e" + (++counter);
        refs.set(ref, new WeakRef(el));
        node.ref = ref;
      }
      if (el.tagName === "INPUT") {
        const type = (el.getAttribute("type") || "text").toLowerCase();
        if (type === "checkbox" || type === "radio") node.checked = Boolean(el.checked);
        else if (type !== "password" && type !== "submit" && type !== "button" && type !== "reset") node.value = String(el.value || "");
        else if (type === "password" && el.value) node.value = "••••";
        if (el.placeholder) node.placeholder = el.placeholder;
      } else if (el.tagName === "TEXTAREA") {
        node.value = String(el.value || "");
        if (el.placeholder) node.placeholder = el.placeholder;
      } else if (el.tagName === "SELECT") {
        node.value = el.selectedOptions?.[0]?.textContent?.trim() || String(el.value || "");
      } else if (el.isContentEditable) {
        node.value = (el.textContent || "").slice(0, 120);
      }
      if (el.tagName === "A" && el.href) {
        const rawHref = el.getAttribute("href") || "";
        if (rawHref && !rawHref.startsWith("javascript:")) node.href = rawHref;
      }
      if (Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true") node.disabled = true;
      const expanded = el.getAttribute("aria-expanded");
      if (expanded === "true" || expanded === "false") node.expanded = expanded === "true";
      if (el.getAttribute("aria-selected") === "true") node.selected = true;

      if (LANDMARK_ROLES.has(role)) {
        node.name = el.getAttribute("aria-label")?.trim() || "";
      }
      nodes.push(node);
      const isLeafInteractive = interactive && !el.shadowRoot && el.tagName !== "SELECT" && !el.querySelector("input,button,a,select,textarea,iframe,[role]");
      if (!isLeafInteractive) {
        walkChildren(el, depth + 1);
      }
    } else {
      const text = directText(el);
      if (text) {
        nodes.push({ depth, role: "text", name: text });
      }
      walkChildren(el, text ? depth + 1 : depth);
    }
  }

  function walkChildren(container, depth) {
    if (nodes.length >= MAX_NODES) return;
    for (const child of childElementsOf(container)) {
      if (nodes.length >= MAX_NODES) break;
      visitElement(child, depth);
    }
  }

  if (rootEl) {
    if (scopeRef || scopeSelector) visitElement(rootEl, 0);
    else walkChildren(rootEl, 0);
  }
  return { nodes, refCount: counter };
})()`;
}

export const EXTRACT_SNAPSHOT_SCRIPT = buildExtractSnapshotScript();

/** Build a script to extract visible text from document.body or a scoped ref/selector. */
export function buildExtractTextScript(options?: { ref?: string; selector?: string }): string {
  const scopeRef = options?.ref ? JSON.stringify(options.ref) : "null";
  const scopeSelector = options?.selector ? JSON.stringify(options.selector) : "null";
  return `(() => {
    const scopeRef = ${scopeRef};
    const scopeSelector = ${scopeSelector};
    let el = document.body;
    if (scopeRef) {
      const map = globalThis[${JSON.stringify(REF_STORE_KEY)}];
      el = map instanceof Map ? map.get(scopeRef)?.deref() : null;
      if (!el || !el.isConnected) throw new Error(${JSON.stringify(`STALE_REF:${options?.ref ?? ""}`)});
    } else if (scopeSelector) {
      el = document.querySelector(scopeSelector);
      if (!el) throw new Error(${JSON.stringify(`Selector not found: ${options?.selector ?? ""}`)});
    }
    return el ? (el.innerText ?? el.textContent ?? "") : "";
  })()`;
}

const INSPECT_STYLE_KEYS = [
  "display", "position", "zIndex", "visibility", "opacity", "pointerEvents",
  "overflow", "overflowX", "overflowY", "boxSizing",
  "width", "height", "margin", "padding",
  "flexDirection", "justifyContent", "alignItems", "gap", "gridTemplateColumns",
  "color", "backgroundColor", "fontSize", "fontWeight", "lineHeight", "textOverflow",
] as const;

/** Build a script to inspect an element's HTML, bounding box, occlusion hit-test, overflow, and computed styles. */
export function buildDomInspectScript(options?: { ref?: string; selector?: string; includeStyles?: boolean; maxHtmlChars?: number }): string {
  const scopeRef = options?.ref ? JSON.stringify(options.ref) : "null";
  const scopeSelector = options?.selector ? JSON.stringify(options.selector) : "null";
  const includeStyles = options?.includeStyles !== false;
  const maxHtmlChars = Math.max(500, Math.min(80_000, options?.maxHtmlChars ?? 16_000));
  return `(() => {
    const scopeRef = ${scopeRef};
    const scopeSelector = ${scopeSelector};
    let el = document.body;
    if (scopeRef) {
      const map = globalThis[${JSON.stringify(REF_STORE_KEY)}];
      el = map instanceof Map ? map.get(scopeRef)?.deref() : null;
      if (!el || !el.isConnected) throw new Error(${JSON.stringify(`STALE_REF:${options?.ref ?? ""}`)});
    } else if (scopeSelector) {
      el = document.querySelector(scopeSelector);
      if (!el) throw new Error(${JSON.stringify(`Selector not found: ${options?.selector ?? ""}`)});
    }
    if (!el) throw new Error("Document body is not available.");
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    const s = win.getComputedStyle(el);
    const r = el.getBoundingClientRect();
    let offsetX = 0, offsetY = 0;
    let curWin = win;
    while (curWin && curWin !== window && curWin.frameElement) {
      const fr = curWin.frameElement.getBoundingClientRect();
      offsetX += fr.left;
      offsetY += fr.top;
      curWin = curWin.parent;
    }
    const topRect = {
      x: Math.round(r.left + offsetX),
      y: Math.round(r.top + offsetY),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
    const visible = s.display !== "none" && s.visibility !== "hidden" && s.opacity !== "0" && r.width > 0 && r.height > 0;
    const inViewport = topRect.width > 0 && topRect.height > 0 &&
      topRect.x + topRect.width > 0 && topRect.y + topRect.height > 0 &&
      topRect.x < window.innerWidth && topRect.y < window.innerHeight;
    let hitTest = "offscreen";
    if (visible && r.width > 0 && r.height > 0) {
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (cx >= 0 && cy >= 0 && cx <= win.innerWidth && cy <= win.innerHeight) {
        const top = doc.elementFromPoint(cx, cy);
        if (!top) hitTest = "none";
        else if (top === el || el.contains(top) || top.contains(el)) hitTest = "clear";
        else {
          const cid = top.id ? "#" + top.id : "";
          const ccls = typeof top.className === "string" && top.className.trim()
            ? "." + top.className.trim().split(/\\s+/).slice(0, 2).join(".")
            : "";
          hitTest = "covered by <" + top.tagName.toLowerCase() + cid + ccls + ">";
        }
      }
    }
    let styles;
    if (${includeStyles ? "true" : "false"}) {
      styles = {};
      for (const prop of ${JSON.stringify(INSPECT_STYLE_KEYS)}) {
        const val = s[prop];
        if (val !== undefined && val !== "" && val !== "none" && val !== "normal" && val !== "auto" && val !== "0px") {
          styles[prop] = val;
        }
      }
    }
    const rawHtml = el.outerHTML || "";
    const maxLen = ${maxHtmlChars};
    const htmlTruncated = rawHtml.length > maxLen;
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id || "",
      className: typeof el.className === "string" ? el.className : "",
      role: el.getAttribute("role") || "",
      rect: topRect,
      inViewport,
      visible,
      disabled: Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true",
      overflow: {
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      },
      hitTest,
      styles,
      html: htmlTruncated ? rawHtml.slice(0, maxLen) : rawHtml,
      htmlTruncated,
    };
  })()`;
}
