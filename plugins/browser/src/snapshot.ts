import type { ConsoleEntry, NetworkEntry } from "./contract.ts";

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

/** Format recent console entries for model reading. */
export function formatConsoleLogs(
  entries: readonly ConsoleEntry[],
  options: { onlyErrors?: boolean; limit?: number } = {},
): FormattedText {
  const filtered = options.onlyErrors
    ? entries.filter(entry => entry.level === "error" || entry.level === "warning" || entry.level === "pageerror")
    : entries;
  const limit = options.limit ?? 80;
  const truncated = filtered.length > limit;
  const slice = filtered.slice(-limit);
  const lines = slice.map(entry => {
    const time = new Date(entry.timestamp).toISOString().slice(11, 23);
    const loc = entry.location ? ` (${entry.location})` : "";
    return `[${time}] ${entry.level.toUpperCase()}: ${entry.text}${loc}`;
  });
  return { content: lines.join("\n"), truncated };
}

/** Format recent network entries for model reading. */
export function formatNetworkLogs(
  entries: readonly NetworkEntry[],
  options: { onlyErrors?: boolean; limit?: number } = {},
): FormattedText {
  const filtered = options.onlyErrors
    ? entries.filter(entry => entry.error !== null || (entry.status !== null && entry.status >= 400))
    : entries;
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
    return `${entry.method} ${status} [${entry.resourceType}]${dur} ${entry.url}`;
  });
  return { content: lines.join("\n"), truncated };
}

export const REF_STORE_KEY = "__asterismBrowserRefs";
export const TRANSIENT_REF_ATTR = "data-asterism-target-ref";

/**
 * Self-contained browser-context script that extracts a structured semantic/ARIA outline
 * and assigns [eN] refs stored in a non-intrusive page-scoped WeakRef map (without mutating DOM).
 */
export const EXTRACT_SNAPSHOT_SCRIPT = `(() => {
  const STORE = ${JSON.stringify(REF_STORE_KEY)};
  const refs = new Map();
  globalThis[STORE] = refs;
  let counter = 0;
  const MAX_NODES = 600;
  const nodes = [];

  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "PATH", "META", "LINK", "HEAD"]);
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "textbox", "searchbox", "combobox", "listbox", "option",
    "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio",
    "slider", "spinbutton", "treeitem"
  ]);
  const LANDMARK_ROLES = new Set(["main", "navigation", "banner", "contentinfo", "complementary", "region", "dialog", "alertdialog", "form", "search"]);

  function isVisible(el) {
    if (!(el instanceof Element)) return false;
    const style = getComputedStyle(el);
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
    const aria = el.getAttribute("aria-label");
    if (aria && aria.trim()) return aria.trim();
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy.split(/\\s+/).map(id => document.getElementById(id)?.textContent?.trim() || "").filter(Boolean).join(" ");
      if (text) return text;
    }
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      if (el.labels && el.labels.length > 0) {
        const text = Array.from(el.labels).map(l => l.textContent?.trim() || "").filter(Boolean).join(" ");
        if (text) return text;
      }
      if ("value" in el && (el.type === "submit" || el.type === "button" || el.type === "reset") && el.value) return el.value;
    }
    if (el instanceof HTMLImageElement) return el.alt?.trim() || "";
    const title = el.getAttribute("title");
    const text = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
    return text || (title ? title.trim() : "");
  }

  function directText(el) {
    let out = "";
    for (const child of el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) out += child.textContent || "";
    }
    return out.replace(/\\s+/g, " ").trim();
  }

  function walk(root, depth) {
    if (nodes.length >= MAX_NODES) return;
    const children = root instanceof Element && root.shadowRoot ? root.shadowRoot.children : root.children;
    for (const el of children) {
      if (nodes.length >= MAX_NODES) break;
      if (SKIP_TAGS.has(el.tagName)) continue;
      if (el.getAttribute("aria-hidden") === "true") continue;
      if (!isVisible(el)) continue;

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
        if (el instanceof HTMLInputElement) {
          if (el.type === "checkbox" || el.type === "radio") node.checked = el.checked;
          else if (el.type !== "password" && el.type !== "submit" && el.type !== "button" && el.type !== "reset") node.value = el.value;
          else if (el.type === "password" && el.value) node.value = "••••";
          if (el.placeholder) node.placeholder = el.placeholder;
        } else if (el instanceof HTMLTextAreaElement) {
          node.value = el.value;
          if (el.placeholder) node.placeholder = el.placeholder;
        } else if (el instanceof HTMLSelectElement) {
          node.value = el.selectedOptions[0]?.textContent?.trim() || el.value;
        } else if (el.isContentEditable) {
          node.value = (el.textContent || "").slice(0, 120);
        }
        if (el instanceof HTMLAnchorElement && el.href) {
          const rawHref = el.getAttribute("href") || "";
          if (rawHref && !rawHref.startsWith("javascript:")) node.href = rawHref;
        }
        if ("disabled" in el && el.disabled || el.getAttribute("aria-disabled") === "true") node.disabled = true;
        const expanded = el.getAttribute("aria-expanded");
        if (expanded === "true" || expanded === "false") node.expanded = expanded === "true";
        if (el.getAttribute("aria-selected") === "true") node.selected = true;

        // Avoid duplicating noisy full subtree text on container landmarks
        if (LANDMARK_ROLES.has(role)) {
          node.name = el.getAttribute("aria-label")?.trim() || "";
        }
        nodes.push(node);
        // Do not descend into simple leaf interactive controls whose text is already captured as name
        const isLeafInteractive = interactive && !el.shadowRoot && el.tagName !== "SELECT" && !el.querySelector("input,button,a,select,textarea,[role]");
        if (!isLeafInteractive) {
          walk(el, depth + 1);
        }
      } else {
        const text = directText(el);
        if (text) {
          nodes.push({ depth, role: "text", name: text });
        }
        walk(el, text ? depth + 1 : depth);
      }
    }
  }

  if (document.body) walk(document.body, 0);
  return { nodes, refCount: counter };
})()`;
