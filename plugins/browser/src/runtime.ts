import {
  defineModule,
  definePlugin,
  implementCall,
  implementChannel,
  implementCreation,
  implementResource,
  implementTool,
  PluginApiError,
  type CallResult,
  type ObjectReader,
  type ResourceRef,
} from "@asterism-app/sdk/runtime";
import { defineAgentCreation } from "@asterism-app/builtin-api/runtime";
import { ResourceNoticeRaised, type Json } from "@asterism-app/sdk/contracts";
import {
  BrowserAct,
  BrowserChannel,
  BrowserEval,
  BrowserNavigate,
  BrowserRead,
  BrowserResource,
  BrowserSee,
  BrowserSettingsConfig,
  BrowserView,
  BrowserWait,
  CancelInstallChromium,
  ClearBrowserLogs,
  ClearBrowserProfile,
  CloseBrowser,
  CreateBrowser,
  EngineStatusChanged,
  EvalConsole,
  FALLBACK_VIEWPORT,
  GetEngineStatus,
  GetNetworkDetail,
  InstallChromium,
  RemoveManagedChromium,
  StartBrowser,
  browserCard,
  type BrowserResourceState,
} from "./contract.ts";
import { BrowserEngineManager } from "./engine.ts";
import { messages, namespace } from "./messages.ts";
import { BrowserPageSession, type BrowserViewer } from "./page-session.ts";
import { BrowserError, BrowserSingleton } from "./singleton.ts";
import { defaultTitleForUrl, normalizeUrl } from "./url.ts";

const browserModule = defineModule(plugin => {
  const settings = plugin.config(BrowserSettingsConfig);
  const pages = new Map<string, { ref: ResourceRef; session: BrowserPageSession; closeActivity(): void }>();

  let singleton!: BrowserSingleton;
  const hostSurfaceCount = () => [...pages.values()].filter(entry => entry.session.usingHostSurface).length;
  const engine = new BrowserEngineManager(plugin, () => settings.get(), () => singleton.activeLeaseCount + hostSurfaceCount());
  singleton = new BrowserSingleton(
    engine,
    () => settings.get(),
    () => { void engine.publishStatus(); },
    (message, error) => plugin.log.error(message, error),
  );

  const isEngineAvailable = async () => (await engine.resolveEngine()) !== null;
  const shouldUseHostSurface = () => plugin.webSurfaces.available && !settings.get().executablePath.trim();

  const unsubscribeSettings = settings.subscribe(() => {
    void engine.publishStatus();
    for (const entry of pages.values()) {
      void entry.session.refreshEngineAvailability();
    }
  });

  plugin.lifetime.defer(async () => {
    unsubscribeSettings();
    engine.cancelInstall();
    await singleton.closeAll();
  });

  const releasePage = async (id: string): Promise<void> => {
    const entry = pages.get(id);
    if (!entry) return;
    pages.delete(id);
    try {
      await entry.session.dispose();
    } finally {
      entry.closeActivity();
    }
  };

  function getOrCreatePage(state: BrowserResourceState, ref: ResourceRef): BrowserPageSession {
    const existing = pages.get(ref.id);
    if (existing) return existing.session;
    let endActivity: (() => void) | undefined;
    const closeActivity = () => { endActivity?.(); endActivity = undefined; };
    const session = new BrowserPageSession(
      ref.id,
      state,
      singleton,
      plugin.webSurfaces,
      shouldUseHostSurface,
      isEngineAvailable,
      alive => {
        void engine.publishStatus();
        if (!alive) {
          closeActivity();
          return;
        }
        if (plugin.lifetime.signal.aborted || pages.get(ref.id)?.session !== session) return;
        endActivity = plugin.execution.openInstanceActivity(ref);
      },
      (message, error) => {
        plugin.log.error(message, error);
        if (!plugin.lifetime.signal.aborted && pages.get(ref.id)?.session === session) {
          try {
            plugin.object(ref.sessionId, BrowserResource, ref.id).events.publish(ResourceNoticeRaised, {
              kind: "error",
              title: { ...messages["resource.label"] },
            });
          } catch {
            /* Object left current set. */
          }
        }
      },
    );
    pages.set(ref.id, { ref, session, closeActivity });
    return session;
  }

  function requirePage(object: ObjectReader): BrowserPageSession {
    const data = object.snapshot()?.data;
    if (!data) throw new BrowserError("page_removed", "The browser resource is no longer available.");
    return getOrCreatePage(BrowserResource.stateSchema.parse(data), object.ref);
  }

  async function outcome<T extends Json>(signal: AbortSignal, work: () => Promise<T>): Promise<CallResult<T>> {
    try {
      signal.throwIfAborted();
      return { kind: "succeeded", data: await work() };
    } catch (error) {
      if (signal.aborted || (error instanceof BrowserError && error.code === "cancelled")) {
        return { kind: "cancelled", message: "The browser operation was cancelled. The page remains open." };
      }
      if (error instanceof BrowserError) {
        return { kind: "failed", error: { code: error.code, message: error.message } };
      }
      return { kind: "failed", error: { code: "browser_error", message: error instanceof Error ? error.message : String(error) } };
    }
  }

  return {
    events: [EngineStatusChanged],
    resources: [
      implementResource(BrowserResource, BrowserView, {
        card: browserCard,
        template: { current: [] },
        creation: implementCreation(CreateBrowser, {
          prepare(input) {
            if (input.url) {
              try {
                normalizeUrl(input.url);
              } catch (error) {
                throw new PluginApiError("invalid_argument", error instanceof Error ? error.message : "Invalid URL.");
              }
            }
            return { action: "accept" };
          },
          create(input) {
            const url = input.url ? normalizeUrl(input.url) : "about:blank";
            const viewport = {
              width: input.width ?? FALLBACK_VIEWPORT.width,
              height: input.height ?? FALLBACK_VIEWPORT.height,
            };
            return {
              title: input.title ?? defaultTitleForUrl(url),
              data: { url, viewport },
            };
          },
        }),
        project: state => state,
        inspect: async (state, object) => {
          const live = pages.get(object.ref.id)?.session.status;
          if (live) {
            return {
              state: live.state,
              url: live.url,
              title: live.title,
              viewport: live.viewport,
              viewportMode: live.viewportMode,
              mobile: live.mobile,
              colorScheme: live.colorScheme,
              consoleErrors: live.errorCount,
              networkErrors: live.networkErrorCount,
              lastDialog: live.lastDialog,
            };
          }
          return {
            state: "inactive",
            url: state.url,
            title: "",
            viewport: state.viewport,
            viewportMode: "auto",
            mobile: false,
            colorScheme: "no-preference",
            consoleErrors: 0,
            networkErrors: 0,
            lastDialog: null,
          };
        },
        attach(_state, object, lifetime) {
          // Strict lazy startup: do NOT start Chromium on attach; only bind disposal cleanup.
          lifetime.defer(() => releasePage(object.ref.id));
        },
        disposalWarnings: () =>
          [...pages.values()]
            .filter(entry => entry.session.alive)
            .map(entry => ({ resource: entry.ref, warning: messages["warning.active"] })),
      }),
    ],
    channels: [
      implementChannel(BrowserChannel, channel => {
        const session = requirePage(channel.object);
        const viewer: BrowserViewer = { send: frame => channel.send(frame) };
        const receive = session.attachViewer(viewer);
        channel.onMessage(receive);
        channel.signal.addEventListener("abort", () => session.detachViewer(viewer), { once: true });
      }),
    ],
    calls: [
      implementCall(StartBrowser, async (_input, { object }) => {
        try {
          return await requirePage(object).start();
        } catch (error) {
          throw new PluginApiError("unavailable", error instanceof Error ? error.message : "Could not start browser page.");
        }
      }),
      implementCall(CloseBrowser, async (_input, { object }) => {
        await pages.get(object.ref.id)?.session.close();
        return null;
      }),
      implementCall(ClearBrowserLogs, async ({ kind }, { object }) => {
        pages.get(object.ref.id)?.session.clearLogs(kind);
        return null;
      }),
      implementCall(GetNetworkDetail, async ({ id }, { object }) => {
        const session = pages.get(object.ref.id)?.session;
        if (!session) return null;
        return session.getNetworkDetail(id);
      }),
      implementCall(EvalConsole, async ({ expression }, { object }) => {
        const session = requirePage(object);
        return session.evalForConsole(expression);
      }),
      implementCall(GetEngineStatus, async () => engine.status()),
      implementCall(InstallChromium, async ({ mirror }) => engine.startInstall(mirror)),
      implementCall(CancelInstallChromium, async () => {
        engine.cancelInstall();
        return null;
      }),
      implementCall(RemoveManagedChromium, async () => {
        try {
          await singleton.closeAll();
          return await engine.removeManagedChromium();
        } catch (error) {
          throw new PluginApiError("conflict", error instanceof Error ? error.message : String(error));
        }
      }),
      implementCall(ClearBrowserProfile, async () => {
        await Promise.allSettled([...pages.values()].map(entry => entry.session.close()));
        return engine.clearProfile(() => singleton.closeAll());
      }),
    ],
    tools: [
      implementTool(BrowserRead, {
        call: (_state, target, _args, { object, signal }) =>
          outcome(signal, () => requirePage(object).read(target, signal)),
        toModel: data => {
          const header = [
            `Browser (${data.source}): ${data.url}`,
            data.title ? `Title: ${data.title}` : null,
            `Viewport: ${data.viewport.width}x${data.viewport.height} (${data.viewportMode})`,
            data.refCount !== undefined ? `Interactive refs: ${data.refCount}` : null,
            data.totalCount !== undefined ? `Total entries: ${data.totalCount}` : null,
            data.lastId !== undefined ? `Last ID: ${data.lastId}` : null,
            data.consoleErrors > 0 ? `Console errors: ${data.consoleErrors}` : null,
            data.networkErrors > 0 ? `Network errors: ${data.networkErrors}` : null,
            data.lastDialog ? `Last dialog: ${data.lastDialog}` : null,
            data.truncated ? "(output truncated)" : null,
          ].filter(Boolean).join(" | ");
          return data.content ? `${header}\n\n${data.content}` : `${header}\n\n(empty)`;
        },
      }),
      implementTool(BrowserSee, {
        call: (_state, target, _args, { object, signal }) =>
          outcome(signal, async () => {
            const shot = await requirePage(object).see(target, signal);
            const image = await object.content.stage(shot.png);
            return {
              image,
              url: shot.url,
              title: shot.title,
              viewport: shot.viewport,
              viewportMode: shot.viewportMode,
              fullPage: shot.fullPage,
              ...(shot.target ? { target: shot.target } : {}),
            };
          }),
        toModel: data => [
          {
            kind: "text",
            text: `Browser screenshot (${data.viewport.width}×${data.viewport.height}, ${data.viewportMode}${data.target ? `, element ${data.target}` : data.fullPage ? ", full page" : ""}): ${data.url}${data.title ? ` — ${data.title}` : ""}`,
          },
          { kind: "file", file: data.image, mediaType: "image/png", filename: "browser.png" },
        ],
      }),
      implementTool(BrowserWait, {
        call: (_state, target, args, { object, signal }) =>
          outcome(signal, () => requirePage(object).wait(target, args.timeout, signal)),
      }),
      implementTool(BrowserNavigate, {
        call: (_state, _target, args, { object, signal }) =>
          outcome(signal, () => requirePage(object).navigate(args, signal)),
      }),
      implementTool(BrowserAct, {
        call: (_state, _target, args, { object, signal }) =>
          outcome(signal, () => requirePage(object).act(args, signal)),
      }),
      implementTool(BrowserEval, {
        call: (_state, _target, args, { object, signal }) =>
          outcome(signal, () => requirePage(object).evaluate(args.expression, signal)),
      }),
    ],
  };
});

const browserAgentCreation = defineAgentCreation({
  id: CreateBrowser.id,
  creation: CreateBrowser,
  description: "Create a shared interactive Chromium browser page resource for inspecting, testing, and debugging web pages.",
  guidelines: [
    "All Browser resources share one persistent Chromium profile (cookies, logins, and site storage) across resources and sessions.",
    "Creation does not launch Chromium immediately; the page starts lazily on first user interaction or browser tool call.",
    "Each resource represents a single page. Popups and target=\"_blank\" links redirect into the same page.",
  ],
});

export default definePlugin({
  namespace,
  modules: [browserModule, browserAgentCreation],
});
