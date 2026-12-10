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

export const browserStatusSchema = z.strictObject({
  state: browserStateSchema,
  url: z.string(),
  title: z.string(),
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  viewport: viewportSchema,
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
  | { type: "nav"; action: "back" | "forward" | "reload" | "stop" }
  | { type: "viewport"; width: number; height: number }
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
// Model-facing tools
// ---------------------------------------------------------------------------

export const browserReadTargetSchema = z.union([
  z.null().describe("Read an interactive ARIA/DOM snapshot with short element refs ([e1], [e2], ...), current URL, title, and recent console/network error counts."),
  z.strictObject({
    source: z.enum(["snapshot", "text", "console", "network"]).describe("snapshot: structured interactive outline with [eN] refs for browser_act. text: visible page text. console: recent console entries. network: recent network requests."),
    onlyErrors: z.boolean().optional().describe("For console or network, return only warning/error entries or failed/4xx/5xx requests."),
    limit: z.number().int().positive().max(200).optional().describe("Maximum entries for console/network, or maximum character budget (x100) for snapshot/text."),
  }),
]).describe("Selects what to read from the browser page. Null returns the interactive snapshot with [eN] refs reusable by browser_act.");

export const browserReadResultSchema = z.strictObject({
  source: z.enum(["snapshot", "text", "console", "network"]),
  url: z.string(),
  title: z.string(),
  viewport: viewportSchema,
  content: z.string(),
  truncated: z.boolean(),
  refCount: z.number().int().nonnegative().optional(),
  consoleErrors: z.number().int().nonnegative(),
  networkErrors: z.number().int().nonnegative(),
  lastDialog: z.string().nullable(),
}).describe("Observed page content, metadata, and recent diagnostic counts.");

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
    fullPage: z.boolean().optional().describe("Capture the full scrollable page instead of only the current viewport."),
  }),
]).describe("Selects viewport or full-page PNG capture of the browser page.");

export const browserSeeResultSchema = z.strictObject({
  image: contentRefSchema,
  url: z.string(),
  title: z.string(),
  viewport: viewportSchema,
  fullPage: z.boolean(),
}).describe("Captured PNG screenshot and page dimensions.");

export const BrowserSee = defineImplementation({
  ...namespace.data("page.see-result", browserSeeResultSchema),
  resource: BrowserResource,
  tool: See,
  targetSchema: browserSeeTargetSchema,
  effect: "read",
  execution: "parallel",
});

export const browserWaitTargetSchema = z.union([
  z.null().describe("Wait until the page finishes loading and network activity settles."),
  z.strictObject({
    selector: z.string().min(1).optional().describe("CSS or Playwright selector to wait for."),
    text: z.string().min(1).optional().describe("Visible text substring to wait for."),
    url: z.string().min(1).optional().describe("URL substring to wait for."),
    state: z.enum(["visible", "hidden", "attached", "detached"]).optional().describe("Target element state when selector or text is specified; defaults to visible."),
    loadState: z.enum(["load", "domcontentloaded", "networkidle"]).optional().describe("Page load state to wait for when no selector, text, or url is given; defaults to networkidle."),
  }),
]).describe("Condition to wait for on the browser page. Null waits for load and network idle.");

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

export const browserNavigateArgsSchema = z.strictObject({
  url: z.string().trim().min(1).max(8192).optional().describe("Destination URL to open in this page. Schemes default to https:// when omitted unless localhost/127.0.0.1."),
  action: z.enum(["goto", "back", "forward", "reload"]).optional().describe("Navigation action; defaults to goto when url is provided, otherwise reload."),
  viewport: viewportSchema.optional().describe("Optional logical viewport size to apply before or during navigation."),
  waitUntil: z.enum(["domcontentloaded", "load", "networkidle"]).optional().describe("Navigation settle target; defaults to domcontentloaded."),
}).describe("Navigate this single-page browser resource or update its logical viewport.");

export const browserNavigateResultSchema = z.strictObject({
  url: z.string(),
  title: z.string(),
  status: z.number().int().nullable(),
  viewport: viewportSchema,
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  consoleErrors: z.number().int().nonnegative(),
  networkErrors: z.number().int().nonnegative(),
}).describe("Final URL, title, HTTP status, viewport, and diagnostic error counts after navigation.");

const NavigateTool = defineTool({
  id: namespace.name("tool.browser_navigate"),
  name: "browser_navigate",
  description: "Navigate a browser page to a URL, move back/forward, reload, or resize its logical viewport.",
  guidelines: [
    "Each browser resource represents a single page backed by a shared persistent profile. Starting a navigation lazily launches the page if inactive.",
    "Popups and links targeting a new window are redirected into this same page.",
    "After navigation, call read to obtain interactive [eN] refs or see to inspect rendered pixels.",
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

export const browserActArgsSchema = z.strictObject({
  action: z.enum(["click", "dblclick", "hover", "fill", "type", "press", "select", "check", "uncheck", "scroll"]).describe("Interaction to perform on the page."),
  ref: z.string().trim().min(1).optional().describe("Element ref from the latest read snapshot, such as e12."),
  selector: z.string().trim().min(1).optional().describe("Fallback CSS/Playwright selector when ref is not used."),
  x: z.number().optional().describe("Logical viewport X coordinate for coordinate-based click, dblclick, hover, or scroll."),
  y: z.number().optional().describe("Logical viewport Y coordinate for coordinate-based click, dblclick, hover, or scroll."),
  text: z.string().optional().describe("Text for fill or type."),
  key: z.string().optional().describe("Key name for press (Playwright key syntax)."),
  value: z.string().optional().describe("Option value or label for select."),
  deltaX: z.number().optional().describe("Horizontal scroll delta in pixels for scroll."),
  deltaY: z.number().optional().describe("Vertical scroll delta in pixels for scroll; defaults to 500 when omitted."),
  dialog: z.enum(["accept", "dismiss"]).optional().describe("Action to apply if this interaction opens an alert, confirm, or prompt dialog."),
  dialogText: z.string().optional().describe("Optional prompt text when dialog is accept."),
}).describe("Perform one user interaction on the browser page using a snapshot ref, selector, or viewport coordinates.");

export const browserActResultSchema = z.strictObject({
  action: z.string(),
  url: z.string(),
  title: z.string(),
  navigated: z.boolean(),
  dialog: z.string().nullable(),
  newConsoleErrors: z.array(z.string()),
  newNetworkErrors: z.array(z.string()),
}).describe("Observed state after performing the interaction, including any dialog or newly emitted errors.");

const ActTool = defineTool({
  id: namespace.name("tool.browser_act"),
  name: "browser_act",
  description: "Interact with elements on a browser page (click, fill, type, press, hover, select, check, scroll).",
  guidelines: [
    "Prefer ref values obtained from the latest read snapshot. Refs are invalidated when elements detach or the page navigates; re-read after navigation or major DOM updates.",
    "JavaScript alert, confirm, and prompt dialogs are auto-dismissed unless args.dialog is set.",
    "Popups triggered by clicks are redirected into the same page and reported via navigated.",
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
  expression: z.string().min(1).max(65536).describe("JavaScript expression or async IIFE evaluated in the page context. Must return a JSON-serializable value or undefined."),
}).describe("Evaluate JavaScript in the current page document context.");

export const browserEvalResultSchema = z.strictObject({
  url: z.string(),
  value: z.string(),
  truncated: z.boolean(),
}).describe("JSON-formatted evaluation output and current URL.");

const EvalTool = defineTool({
  id: namespace.name("tool.browser_eval"),
  name: "browser_eval",
  description: "Evaluate a JavaScript expression inside the browser page context to inspect state or run assertions.",
  guidelines: [
    "The expression runs in the active page frame. Promises are awaited before serialization.",
    "Output is JSON-serialized and bounded in length.",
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
