const SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/;
const HOST_PORT_RE = /^([a-zA-Z\d.-]+|\[[a-fA-F\d:]+\]):\d+(\/|\?|#|$)/;
const LOCAL_HOST_RE = /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|::1)(:\d+)?(\/|\?|#|$)/i;
const ALLOWED_SCHEMES = new Set(["http:", "https:", "about:", "data:", "file:"]);

/** Normalize user or model URL input into a navigable URL; defaults localhost/loopback to http:// and other hosts to https://. */
export function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "about:blank";
  const candidate = LOCAL_HOST_RE.test(trimmed)
    ? `http://${trimmed}`
    : HOST_PORT_RE.test(trimmed)
      ? `https://${trimmed}`
      : SCHEME_RE.test(trimmed)
        ? trimmed
        : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    throw new Error(`Unsupported URL scheme: ${parsed.protocol}`);
  }
  return parsed.toString();
}

/** Derive a concise default resource title from an initial URL. */
export function defaultTitleForUrl(url: string): string {
  if (!url || url === "about:blank") return "Browser";
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.host || "Browser";
    }
    return "Browser";
  } catch {
    return "Browser";
  }
}

/** Format byte sizes for settings display. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return index === 0 ? `${Math.round(value)} ${units[index]}` : `${value.toFixed(1)} ${units[index]}`;
}

/** Extract a [0, 1] progress fraction from Playwright installer output lines when present. */
export function parseInstallProgress(line: string): number | null {
  const match = line.match(/(\d{1,3})%/);
  if (!match) return null;
  const pct = Number(match[1]);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  return pct / 100;
}
