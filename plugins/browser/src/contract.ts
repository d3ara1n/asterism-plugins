import { z } from "zod";
import {
  contentRefSchema,
  defineCall,
  defineChannel,
  defineCreation,
  defineImplementation,
  defineTool,
  type CardAppearance,
} from "@asterism-app/sdk/contracts";
import { Read, See, Wait } from "@asterism-app/builtin-api/contracts";
import { namespace } from "./messages.ts";

export const browserCard: CardAppearance = { width: 640, height: 460, minWidth: 360, minHeight: 280 };

export const viewportSchema = z.strictObject({
  width: z.number().int().min(200).max(3840).describe("Logical viewport width in CSS pixels."),
  height: z.number().int().min(160).max(2160).describe("Logical viewport height in CSS pixels."),
});
export type Viewport = z.infer<typeof viewportSchema>;

export const viewportModeSchema = z.enum(["auto", "fixed"]);
export type ViewportMode = z.infer<typeof viewportModeSchema>;

export const viewportPresetSchema = z.enum(["mobile", "tablet", "desktop"]);
export type ViewportPresetId = z.infer<typeof viewportPresetSchema>;

export interface ViewportPreset {
  readonly id: ViewportPresetId;
  readonly width: number;
  readonly height: number;
  readonly mobile: boolean;
  readonly dpr: number;
}

export { VIEWPORT_PRESETS } from "./viewport-layout.ts";

export const colorSchemeSchema = z.enum(["no-preference", "light", "dark"]);
export type ColorScheme = z.infer<typeof colorSchemeSchema>;

export const FALLBACK_VIEWPORT: Viewport = { width: 1280, height: 720 };

export const browserSettingsSchema = z.strictObject({
  executablePath: z.string().max(4096),
  downloadMirror: z.string().max(1024),
  useSystemChromeFallback: z.boolean(),
  headless: z.boolean(),
});
export type BrowserSettings = z.infer<typeof browserSettingsSchema>;

export const BrowserSettingsConfig = namespace.config(browserSettingsSchema, {
  executablePath: "",
  downloadMirror: "",
  useSystemChromeFallback: true,
  headless: true,
});

export const browserResourceStateSchema = z.strictObject({
  url: z.string().max(8192),
  viewport: viewportSchema,
});
export type BrowserResourceState = z.infer<typeof browserResourceStateSchema>;

export const BrowserResource = namespace.resource("page", browserResourceStateSchema);
export const BrowserView = namespace.data("page.card", browserResourceStateSchema);

export const CreateBrowser = defineCreation(BrowserResource, {
  id: namespace.name("page.create"),
  schema: z.strictObject({
    title: z.string().trim().min(1).max(160).optional().describe("Display title; defaults to Browser or the initial hostname."),
    url: z.string().trim().max(8192).optional().describe("Initial URL to load when the page starts; defaults to about:blank."),
    width: z.number().int().min(200).max(3840).optional().describe("Fallback viewport width in CSS pixels when no view is mounted."),
    height: z.number().int().min(160).max(2160).optional().describe("Fallback viewport height in CSS pixels when no view is mounted."),
  }).describe("Create a single-page browser resource backed by the shared persistent Chromium instance. The page starts lazily on first interaction or tool call."),
});

export const browserStateSchema = z.enum(["inactive", "starting", "ready", "navigating", "error"]);
export type BrowserState = z.infer<typeof browserStateSchema>;

export const consoleEntrySchema = z.strictObject({
  id: z.number().int().nonnegative(),
  timestamp: z.number(),
  level: z.string(),
  text: z.string(),
  location: z.string().nullable(),
});
export type ConsoleEntry = z.infer<typeof consoleEntrySchema>;

export const networkEntrySchema = z.strictObject({
  id: z.number().int().nonnegative(),
  timestamp: z.number(),
  method: z.string(),
  url: z.string(),
  resourceType: z.string(),
  status: z.number().int().nullable(),
  ok: z.boolean().nullable(),
  error: z.string().nullable(),
  durationMs: z.number().nullable(),
});
export type NetworkEntry = z.infer<typeof networkEntrySchema>;

export const networkDetailSchema = networkEntrySchema.extend({
  statusText: z.string().nullable(),
  mimeType: z.string().nullable(),
  requestHeaders: z.record(z.string(), z.string()),
  requestBody: z.string().nullable(),
  responseHeaders: z.record(z.string(), z.string()),
  responseBody: z.string().nullable(),
  bodyTruncated: z.boolean(),
});
export type NetworkDetail = z.infer<typeof networkDetailSchema>;

export const browserStatusSchema = z.strictObject({
  state: browserStateSchema,
  url: z.string(),
  title: z.string(),
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  viewport: viewportSchema,
  viewportMode: viewportModeSchema,
  mobile: z.boolean(),
  colorScheme: colorSchemeSchema,
  error: z.string().nullable(),
  engineAvailable: z.boolean(),
  consoleCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  networkCount: z.number().int().nonnegative(),
  networkErrorCount: z.number().int().nonnegative(),
  lastDialog: z.string().nullable(),
});
export type BrowserStatus = z.infer<typeof browserStatusSchema>;

export const inactiveBrowserStatus = (state: BrowserResourceState, engineAvailable: boolean): BrowserStatus => ({
  state: "inactive",
  url: state.url,
  title: "",
  canGoBack: false,
  canGoForward: false,
  viewport: { ...state.viewport },
  viewportMode: "auto",
  mobile: false,
  colorScheme: "no-preference",
  error: null,
  engineAvailable,
  consoleCount: 0,
  errorCount: 0,
  networkCount: 0,
  networkErrorCount: 0,
  lastDialog: null,
});

export type BrowserUp =
  | { type: "viewer"; width: number; height: number; dpr: number; active: boolean; codecs?: readonly string[]; liveSurface?: boolean }
  | { type: "ack"; sessionId: number }
  | { type: "keyframe" }
  | {
      type: "mouse";
      action: "move" | "down" | "up" | "wheel";
      x: number;
      y: number;
      button?: "left" | "middle" | "right";
      buttons?: number;
      clickCount?: number;
      deltaX?: number;
      deltaY?: number;
      modifiers?: number;
    }
  | {
      type: "key";
      action: "down" | "up" | "insert";
      key?: string;
      code?: string;
      text?: string;
      keyCode?: number;
      modifiers?: number;
      commands?: readonly string[];
    }
  | { type: "clipboard"; action: "copy" | "cut" }
  | { type: "navigate"; url: string }
  | { type: "nav"; action: "back" | "forward" | "reload" | "stop"; ignoreCache?: boolean }
  | { type: "viewport"; width: number; height: number }
  | { type: "viewport-mode"; mode: "auto" }
  | { type: "viewport-mode"; mode: "fixed"; width: number; height: number; mobile?: boolean; dpr?: number }
  | { type: "color-scheme"; colorScheme: ColorScheme }
  | { type: "refresh" };

export type BrowserDown =
  | { type: "status"; status: BrowserStatus }
  | { type: "surface"; surfaceId: string | null }
  | {
      type: "video";
      codec: string;
      key: boolean;
      data: Uint8Array;
      codedWidth: number;
      codedHeight: number;
      width: number;
      height: number;
      timestamp: number;
    }
  | { type: "frame"; data: Uint8Array; width: number; height: number; sessionId: number }
  | { type: "cursor"; cursor: string }
  | { type: "ime"; active: boolean; x: number; y: number; width: number; height: number }
  | { type: "clipboard"; text: string }
  | { type: "logs"; console: ConsoleEntry[]; network: NetworkEntry[] };

export const BrowserChannel = defineChannel<BrowserUp, BrowserDown>(namespace.name("page.channel"));

export const StartBrowser = defineCall(namespace.name("page.start"), {
  scope: "object",
  input: z.strictObject({}),
  output: browserStatusSchema,
});

export const CloseBrowser = defineCall(namespace.name("page.close"), {
  scope: "object",
  input: z.strictObject({}),
  output: z.null(),
});

export const ClearBrowserLogs = defineCall(namespace.name("page.clear-logs"), {
  scope: "object",
  input: z.strictObject({ kind: z.enum(["console", "network", "all"]) }),
  output: z.null(),
});

export const GetNetworkDetail = defineCall(namespace.name("page.network-detail"), {
  scope: "object",
  input: z.strictObject({ id: z.number().int().positive() }),
  output: networkDetailSchema.nullable(),
});

export const EvalConsole = defineCall(namespace.name("page.eval-console"), {
  scope: "object",
  input: z.strictObject({ expression: z.string().min(1).max(32768) }),
  output: z.strictObject({
    value: z.string(),
    isError: z.boolean(),
    truncated: z.boolean(),
  }),
});

export const engineInstallStateSchema = z.strictObject({
  status: z.enum(["idle", "downloading", "succeeded", "failed", "cancelled"]),
  progress: z.number().min(0).max(1).nullable(),
  message: z.string(),
  error: z.string().nullable(),
});
export type EngineInstallState = z.infer<typeof engineInstallStateSchema>;

export const engineStatusSchema = z.strictObject({
  managedInstalled: z.boolean(),
  managedPath: z.string().nullable(),
  managedBrowsersDir: z.string(),
  systemDetectedPath: z.string().nullable(),
  activeSource: z.enum(["host", "custom", "managed", "system", "none"]),
  activePath: z.string().nullable(),
  profileDir: z.string(),
  profileSizeBytes: z.number().nonnegative(),
  activeLeases: z.number().int().nonnegative(),
  install: engineInstallStateSchema,
});
export type EngineStatus = z.infer<typeof engineStatusSchema>;

export const GetEngineStatus = defineCall(namespace.name("engine.status"), {
  scope: "plugin",
  input: z.strictObject({}),
  output: engineStatusSchema,
});

export const InstallChromium = defineCall(namespace.name("engine.install"), {
  scope: "plugin",
  input: z.strictObject({ mirror: z.string().max(1024).optional() }),
  output: engineInstallStateSchema,
});

export const CancelInstallChromium = defineCall(namespace.name("engine.cancel-install"), {
  scope: "plugin",
  input: z.strictObject({}),
  output: z.null(),
});

export const RemoveManagedChromium = defineCall(namespace.name("engine.remove-managed"), {
  scope: "plugin",
  input: z.strictObject({}),
  output: engineStatusSchema,
});

export const ClearBrowserProfile = defineCall(namespace.name("engine.clear-profile"), {
  scope: "plugin",
  input: z.strictObject({}),
  output: engineStatusSchema,
});

export const EngineStatusChanged = namespace.event("engine.status-changed", {
  source: "plugin",
  semantics: { kind: "snapshot", key: [] },
  schema: engineStatusSchema,
});

// ---------------------------------------------------------------------------
// Model-facing tools (6-tool surface: shared read/see/wait + browser_navigate/act/eval)
// ---------------------------------------------------------------------------

export const browserReadTargetSchema = z.union([
  z.null().describe("Read an interactive ARIA/DOM snapshot with short element refs ([e1], [e2], ...) reusable by browser_act, see, and scoped read."),
  z.strictObject({
    source: z.enum(["snapshot", "text", "dom", "console", "network"]).describe(
      "snapshot: interactive outline with [eN] refs (traverses Shadow DOM and same-origin iframes). " +
      "text: visible text. " +
      "dom: element HTML, bounding box, viewport/occlusion hit-test, overflow, and computed styles. " +
      "console: buffered console messages and uncaught exceptions (last 200) with #id, level, preview, and location. " +
      "network: buffered network requests (last 200) with #id, method, status, type, duration, and URL, or single-request headers and bodies when requestId is set.",
    ),
    ref: z.string().trim().min(1).optional().describe("Element ref from the latest snapshot to scope snapshot, text, or dom reads."),
    selector: z.string().trim().min(1).optional().describe("CSS selector to scope snapshot, text, or dom reads when ref is not provided."),
    maxChars: z.number().int().min(500).max(100_000).optional().describe("Character budget for snapshot, text, dom, or network detail body; defaults to 24000."),
    includeStyles: z.boolean().optional().describe("For dom reads, include key computed CSS styles; defaults to true."),
    onlyErrors: z.boolean().optional().describe("For console or network lists, return only warning/error entries or failed/4xx/5xx requests."),
    sinceId: z.number().int().nonnegative().optional().describe("For console or network lists, return only entries with id greater than sinceId (reuse lastId from a previous read)."),
    resourceType: z.string().trim().min(1).optional().describe("For network lists, filter by resource type (for example fetch, xhr, document, script, stylesheet, image)."),
    filter: z.string().trim().min(1).optional().describe("For console or network lists, case-insensitive substring filter applied to message text/location or request URL/method."),
    limit: z.number().int().positive().max(200).optional().describe("Maximum entries returned for console or network lists; defaults to 80."),
    requestId: z.number().int().positive().optional().describe("For network reads, entry #id from a network list to inspect full request/response headers, POST payload, and response body."),
  }),
]).describe(
  "Selects what to observe from the browser page. Null returns the interactive snapshot with [eN] refs (up to 600 nodes). " +
  "Console and network buffers retain the last 200 entries; pass sinceId from a previous result's lastId for incremental reads, and pass requestId to inspect headers and bodies of one network entry.",
);

export const browserReadResultSchema = z.strictObject({
  source: z.enum(["snapshot", "text", "dom", "console", "network"]),
  url: z.string(),
  title: z.string(),
  viewport: viewportSchema,
  viewportMode: viewportModeSchema,
  content: z.string(),
  truncated: z.boolean(),
  refCount: z.number().int().nonnegative().optional(),
  totalCount: z.number().int().nonnegative().optional(),
  lastId: z.number().int().nonnegative().optional(),
  consoleErrors: z.number().int().nonnegative(),
  networkErrors: z.number().int().nonnegative(),
  lastDialog: z.string().nullable(),
}).describe("Observed page content, metadata, incremental cursor (lastId), and diagnostic error counts.");

export const BrowserRead = defineImplementation({
  ...namespace.data("page.read-result", browserReadResultSchema),
  resource: BrowserResource,
  tool: Read,
  targetSchema: browserReadTargetSchema,
  effect: "read",
  execution: "parallel",
});

export const browserSeeTargetSchema = z.union([
  z.null().describe("Capture the current viewport as a PNG image."),
  z.strictObject({
    fullPage: z.boolean().optional().describe("Capture the full scrollable page instead of only the current viewport (ignored when ref or selector is set)."),
    ref: z.string().trim().min(1).optional().describe("Element ref from the latest snapshot to scroll into view and capture as a cropped PNG."),
    selector: z.string().trim().min(1).optional().describe("CSS selector to scroll into view and capture as a cropped PNG when ref is not set."),
  }),
]).describe("Selects viewport, full-page, or element-level PNG capture of the browser page.");

export const browserSeeResultSchema = z.strictObject({
  image: contentRefSchema,
  url: z.string(),
  title: z.string(),
  viewport: viewportSchema,
  viewportMode: viewportModeSchema,
  fullPage: z.boolean(),
  target: z.string().optional(),
}).describe("Captured PNG screenshot, page dimensions, and optional element target.");

export const BrowserSee = defineImplementation({
  ...namespace.data("page.see-result", browserSeeResultSchema),
  resource: BrowserResource,
  tool: See,
  targetSchema: browserSeeTargetSchema,
  effect: "read",
  execution: "parallel",
});

export const browserWaitTargetSchema = z.union([
  z.null().describe("Wait for document.readyState === 'complete' and 500 ms with no active HTTP/XHR/fetch requests (WebSocket and SSE streams are ignored)."),
  z.strictObject({
    loadState: z.enum(["domcontentloaded", "load", "networkidle"]).optional().describe("Document/network load state to wait for; defaults to networkidle when no other condition is provided."),
    selector: z.string().min(1).optional().describe("CSS selector to wait for (checked against state)."),
    text: z.string().min(1).optional().describe("Visible text substring to wait for (checked against state)."),
    url: z.string().min(1).optional().describe("Substring expected in location.href."),
    requestUrl: z.string().min(1).optional().describe("Substring of a network request URL to wait for completion (observed after wait starts)."),
    requestStatus: z.number().int().min(100).max(599).optional().describe("Optional exact HTTP status required when requestUrl is set."),
    expression: z.string().min(1).max(8192).optional().describe("JavaScript expression evaluated repeatedly in the page context until it returns a truthy value."),
    state: z.enum(["visible", "hidden", "attached", "detached"]).optional().describe("Target element state when selector or text is specified; defaults to visible."),
  }),
]).describe(
  "Condition to wait for on the browser page. Specify at most one condition (selector, text, url, requestUrl, expression, or loadState). " +
  "Null waits for loadState='networkidle' (document complete plus 500 ms with no in-flight HTTP/XHR/fetch requests, ignoring WebSocket/SSE). " +
  "Defaults to a 30-second timeout when args.timeout is omitted.",
);

export const browserWaitResultSchema = z.strictObject({
  url: z.string(),
  title: z.string(),
  elapsedMs: z.number().nonnegative(),
  matched: z.string(),
}).describe("Observed page URL, title, elapsed wait time, and satisfied condition.");

export const BrowserWait = defineImplementation({
  ...namespace.data("page.wait-result", browserWaitResultSchema),
  resource: BrowserResource,
  tool: Wait,
  targetSchema: browserWaitTargetSchema,
  effect: "read",
  execution: "sequential",
});

export const browserViewportConfigSchema = z.union([
  z.null().describe("Restore adaptive viewport mode so the page matches its mounted view 1:1."),
  z.strictObject({
    preset: viewportPresetSchema.optional().describe("Built-in fixed viewport preset: mobile (390x844, touch), tablet (768x1024, touch), or desktop (1280x720)."),
    width: z.number().int().min(200).max(3840).optional().describe("Fixed logical viewport width in CSS pixels (overrides preset width; required with height when preset is omitted)."),
    height: z.number().int().min(160).max(2160).optional().describe("Fixed logical viewport height in CSS pixels (overrides preset height; required with width when preset is omitted)."),
    mobile: z.boolean().optional().describe("Enable mobile touch emulation and mobile viewport metrics; defaults to true for mobile/tablet presets and false otherwise."),
    deviceScaleFactor: z.number().min(1).max(3).optional().describe("Device scale factor for fixed viewport emulation; defaults to 2."),
  }),
]);
export type BrowserViewportConfig = z.infer<typeof browserViewportConfigSchema>;

export const browserNavigateArgsSchema = z.strictObject({
  url: z.string().trim().min(1).max(8192).optional().describe("Destination URL for goto. Loopback hosts default to http://; other hosts without a scheme default to https://."),
  action: z.enum(["goto", "back", "forward", "reload", "resize", "clear_logs", "clear_storage"]).optional().describe(
    "Page operation. Defaults to goto when url is provided, resize when only viewport or colorScheme is provided, clear_logs when only clearTarget is console/network, otherwise reload.",
  ),
  ignoreCache: z.boolean().optional().describe("Bypass HTTP cache when action is reload."),
  waitUntil: z.enum(["domcontentloaded", "load", "networkidle"]).optional().describe("Navigation settle target for goto, back, forward, or reload; defaults to domcontentloaded."),
  viewport: browserViewportConfigSchema.optional().describe("Update viewport mode: pass a preset or width/height to lock a fixed scaled viewport (reflected in the UI), or null to restore adaptive 1:1 sizing."),
  colorScheme: colorSchemeSchema.optional().describe("Emulate CSS prefers-color-scheme media feature (no-preference, light, or dark)."),
  clearTarget: z.enum(["console", "network", "cookies", "storage", "all"]).optional().describe("Target for clear_logs (console, network, all) or clear_storage (cookies, storage, all for the current origin)."),
}).describe("Navigate a browser page, switch viewport or color-scheme emulation, or clear buffered logs and current-origin storage.");

export const browserNavigateResultSchema = z.strictObject({
  action: z.string(),
  url: z.string(),
  title: z.string(),
  status: z.number().int().nullable(),
  viewport: viewportSchema,
  viewportMode: viewportModeSchema,
  mobile: z.boolean(),
  colorScheme: colorSchemeSchema,
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  consoleErrors: z.number().int().nonnegative(),
  networkErrors: z.number().int().nonnegative(),
}).describe("Observed URL, title, HTTP status, viewport/emulation state, history availability, and diagnostic error counts.");

const NavigateTool = defineTool({
  id: namespace.name("tool.browser_navigate"),
  name: "browser_navigate",
  description: "Navigate a browser page, reload (with optional cache bypass), switch adaptive/fixed device viewport or color-scheme emulation, or clear logs and origin storage.",
  guidelines: [
    "Each browser resource owns one page backed by a shared persistent profile. Starting a navigation lazily launches the page if inactive.",
    "Passing viewport or colorScheme without url or action performs a resize/emulation update without reloading the page. Fixed viewports remain locked and scaled in the card view until reset with viewport: null or changed by the user.",
    "Popups and links targeting a new window redirect into this same page.",
    "clear_storage removes cookies and/or Web Storage (localStorage, sessionStorage, IndexedDB, caches) for the current page origin.",
  ],
  argsSchema: browserNavigateArgsSchema,
});

export const BrowserNavigate = defineImplementation({
  ...namespace.data("page.navigate-result", browserNavigateResultSchema),
  resource: BrowserResource,
  tool: NavigateTool,
  targetSchema: z.null().describe("Select the browser page itself."),
  effect: "write",
  execution: "sequential",
});

export const browserActModifierSchema = z.enum(["Alt", "Control", "Meta", "Shift"]);

export const browserActArgsSchema = z.strictObject({
  action: z.enum([
    "click", "dblclick", "hover", "fill", "type", "press",
    "select", "check", "uncheck", "scroll", "drag", "upload",
  ]).describe("User interaction to perform on the page."),
  ref: z.string().trim().min(1).optional().describe("Element ref from the latest read snapshot (for example e12). Takes precedence over selector and coordinates."),
  selector: z.string().trim().min(1).optional().describe("CSS selector used when ref is omitted."),
  x: z.number().optional().describe("Logical viewport X coordinate for coordinate-based click, dblclick, hover, scroll, or drag start."),
  y: z.number().optional().describe("Logical viewport Y coordinate for coordinate-based click, dblclick, hover, scroll, or drag start."),
  button: z.enum(["left", "middle", "right"]).optional().describe("Mouse button for click or dblclick; defaults to left."),
  modifiers: z.array(browserActModifierSchema).optional().describe("Modifier keys held during click or dblclick (Alt, Control, Meta, Shift)."),
  text: z.string().optional().describe("Text for fill (replaces current value) or type (appends at caret)."),
  key: z.string().optional().describe("Key or chord for press (for example Enter, Escape, Tab, ArrowDown, F5, Control+a, Shift+Tab)."),
  value: z.string().optional().describe("Option value or visible label for select on a <select> element."),
  deltaX: z.number().optional().describe("Horizontal wheel scroll delta in pixels for scroll."),
  deltaY: z.number().optional().describe("Vertical wheel scroll delta in pixels for scroll; defaults to 500 when omitted."),
  toRef: z.string().trim().min(1).optional().describe("Destination element ref for drag."),
  toSelector: z.string().trim().min(1).optional().describe("Destination CSS selector for drag when toRef is omitted."),
  toX: z.number().optional().describe("Destination logical X coordinate for drag."),
  toY: z.number().optional().describe("Destination logical Y coordinate for drag."),
  files: z.array(z.string().min(1)).min(1).max(20).optional().describe("Absolute local file paths for upload on an <input type=\"file\"> element."),
  dialog: z.enum(["accept", "dismiss"]).optional().describe("Action applied if this interaction opens an alert, confirm, or prompt dialog."),
  dialogText: z.string().optional().describe("Optional prompt input text when dialog is accept."),
}).describe("Perform one user interaction on the browser page targeting a snapshot ref, CSS selector, or logical viewport coordinates.");

export const browserActResultSchema = z.strictObject({
  action: z.string(),
  url: z.string(),
  title: z.string(),
  navigated: z.boolean(),
  dialog: z.string().nullable(),
  newConsoleErrors: z.array(z.string()),
  newNetworkErrors: z.array(z.string()),
}).describe("Observed state after performing the interaction, including navigation flag, any JS dialog, and newly emitted console/network errors.");

const ActTool = defineTool({
  id: namespace.name("tool.browser_act"),
  name: "browser_act",
  description: "Interact with elements on a browser page (click, dblclick, hover, fill, type, press, select, check, uncheck, scroll, drag, upload).",
  guidelines: [
    "Target resolution order is ref, then CSS selector, then logical viewport coordinates (x, y). Refs come from the latest read snapshot and invalidate when elements detach or the page navigates.",
    "Elements are scrolled into view and checked for visibility and disabled state before pointer interactions. If another element covers the target center, the failure reports the covering element.",
    "JavaScript alert, confirm, and prompt dialogs are auto-dismissed unless args.dialog is set; the dialog message is returned in dialog.",
    "upload accepts absolute local paths and targets an <input type=\"file\"> via ref or CSS selector. Popups triggered by clicks redirect into the same page and report navigated: true.",
  ],
  argsSchema: browserActArgsSchema,
});

export const BrowserAct = defineImplementation({
  ...namespace.data("page.act-result", browserActResultSchema),
  resource: BrowserResource,
  tool: ActTool,
  targetSchema: z.null().describe("Select the browser page itself."),
  effect: "write",
  execution: "sequential",
});

export const browserEvalArgsSchema = z.strictObject({
  expression: z.string().min(1).max(65536).describe("JavaScript expression or multi-statement async body evaluated in the page context. Promises are awaited and JSON-serialized."),
}).describe("Evaluate JavaScript in the current page document context.");

export const browserEvalResultSchema = z.strictObject({
  url: z.string(),
  value: z.string(),
  truncated: z.boolean(),
}).describe("JSON-formatted evaluation output (bounded to 16000 characters) and current URL.");

const EvalTool = defineTool({
  id: namespace.name("tool.browser_eval"),
  name: "browser_eval",
  description: "Evaluate a JavaScript expression or async function body inside the browser page context to inspect runtime state or run assertions.",
  guidelines: [
    "Runs in the active page frame via CDP Runtime.evaluate so strict page CSP does not block evaluation. Both single expressions and multi-statement bodies with return are accepted; returned Promises are awaited.",
    "Output is JSON-serialized and bounded to 16000 characters.",
  ],
  argsSchema: browserEvalArgsSchema,
});

export const BrowserEval = defineImplementation({
  ...namespace.data("page.eval-result", browserEvalResultSchema),
  resource: BrowserResource,
  tool: EvalTool,
  targetSchema: z.null().describe("Select the browser page itself."),
  effect: "write",
  execution: "sequential",
});
