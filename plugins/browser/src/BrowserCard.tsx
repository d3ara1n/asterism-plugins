import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type WheelEvent,
} from "react";
import { ArrowLeft, ArrowRight, Globe, Network, Play, Power, RotateCw, Settings, Square, Terminal, Trash2 } from "lucide-react";
import {
  CardHeader,
  useI18n,
  useRendererCalls,
  useRendererObject,
  useRendererSettings,
  type CardStatusTone,
} from "@asterism-app/sdk/renderer";
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  EmptyState,
  IconButton,
  Input,
  ScrollArea,
  StatefulButton,
  cn,
  commonMessages,
} from "@asterism-app/sdk/ui";
import {
  ClearBrowserLogs,
  CloseBrowser,
  StartBrowser,
  type BrowserResourceState,
  type BrowserState,
} from "./contract.ts";
import { messages, namespace } from "./messages.ts";
import { useBrowserLink, type BrowserFrame } from "./browser-link.ts";

const STATE_TONES: Record<BrowserState, CardStatusTone> = {
  inactive: "neutral",
  starting: "progress",
  ready: "success",
  navigating: "progress",
  error: "error",
};

function cdpModifiers(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
}

function cdpButton(button: number): "left" | "middle" | "right" {
  if (button === 1) return "middle";
  if (button === 2) return "right";
  return "left";
}

export function BrowserHeader({ data }: { data: BrowserResourceState }) {
  const object = useRendererObject();
  const calls = useRendererCalls();
  const settings = useRendererSettings();
  const i18n = useI18n();
  const { status } = useBrowserLink(object, data);
  const [confirming, setConfirming] = useState(false);
  const [closing, setClosing] = useState(false);

  const close = () => {
    setClosing(true);
    void calls.invoke(CloseBrowser, {}, { object: object.ref })
      .catch(error => console.error("Browser close failed.", error))
      .finally(() => { setClosing(false); setConfirming(false); });
  };

  return (
    <CardHeader
      status={status.state === "inactive" ? undefined : {
        tone: STATE_TONES[status.state],
        label: i18n.formatMessage(messages[`state.${status.state}`]),
      }}
      summary={<bdi className="font-mono">{status.url || data.url}</bdi>}
      actions={
        <>
          <IconButton
            label={i18n.formatMessage(messages["card.settings"])}
            onClick={() => settings.open(namespace.id, "browser")}
          >
            <Settings />
          </IconButton>
          {status.state !== "inactive" && (
            <IconButton
              label={i18n.formatMessage(messages["card.close"])}
              disabled={closing}
              onClick={() => setConfirming(true)}
            >
              <Power />
            </IconButton>
          )}
          <AlertDialog open={confirming} onOpenChange={open => { if (!open && !closing) setConfirming(false); }}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{i18n.formatMessage(messages["card.close"])}</AlertDialogTitle>
                <AlertDialogDescription>{i18n.formatMessage(messages["warning.active"])}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={closing}>{i18n.formatMessage(commonMessages.cancel)}</AlertDialogCancel>
                <AlertDialogAction variant="destructive" disabled={closing} onClick={event => { event.preventDefault(); close(); }}>
                  {i18n.formatMessage(messages["card.close"])}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      }
    />
  );
}

export function BrowserCard({ data }: { data: BrowserResourceState }) {
  const object = useRendererObject();
  const calls = useRendererCalls();
  const settings = useRendererSettings();
  const i18n = useI18n();
  const { link, status, end } = useBrowserLink(object, data);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imeRef = useRef<HTMLInputElement>(null);
  const stageSizeRef = useRef({ width: data.viewport.width, height: data.viewport.height, dpr: 1 });
  const lastMoveRef = useRef(0);
  const composingRef = useRef(false);

  const [urlDraft, setUrlDraft] = useState(status.url || data.url);
  const [urlFocused, setUrlFocused] = useState(false);
  const [starting, setStarting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!urlFocused) setUrlDraft(status.url || data.url);
  }, [status.url, data.url, urlFocused]);

  // Bind Chromium's real viewport 1:1 to the container's unscaled layout dimensions (immune to React Flow canvas zoom).
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let sentOnce = false;
    let lastW = 0;
    let lastH = 0;
    let lastDpr = 0;

    const pushSize = (immediate: boolean) => {
      const w = Math.max(200, Math.round(stage.clientWidth));
      const h = Math.max(160, Math.round(stage.clientHeight));
      if (stage.clientWidth <= 0 || stage.clientHeight <= 0) return;
      const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
      stageSizeRef.current = { width: w, height: h, dpr };

      if (w === lastW && h === lastH && dpr === lastDpr && sentOnce) return;
      const emit = () => {
        lastW = w;
        lastH = h;
        lastDpr = dpr;
        sentOnce = true;
        link.send({ type: "viewer", width: w, height: h, dpr, active: true });
      };

      if (timer) clearTimeout(timer);
      if (immediate || !sentOnce) {
        emit();
      } else {
        timer = setTimeout(emit, 60);
      }
    };

    pushSize(true);
    const observer = new ResizeObserver(() => pushSize(false));
    observer.observe(stage);
    return () => {
      if (timer) clearTimeout(timer);
      observer.disconnect();
      link.send({ type: "viewer", width: 0, height: 0, dpr: 1, active: false });
    };
  }, [link]);

  // Decode binary JPEG frames off the main thread via createImageBitmap and draw 1:1 anchored at top-left so resizes never stretch.
  useEffect(() => {
    let disposed = false;
    let decoding = false;
    let latestPending: BrowserFrame | null = null;

    const renderFrame = async (frame: BrowserFrame) => {
      decoding = true;
      try {
        const bytes = frame.data.byteOffset === 0 && frame.data.byteLength === frame.data.buffer.byteLength
          ? frame.data
          : frame.data.slice();
        const blob = new Blob([bytes.buffer as ArrayBuffer], { type: "image/jpeg" });
        const bitmap = await createImageBitmap(blob);
        try {
          const canvas = canvasRef.current;
          if (!disposed && canvas) {
            const { width: stageW, height: stageH, dpr } = stageSizeRef.current;
            const targetW = Math.max(1, Math.round(stageW * dpr));
            const targetH = Math.max(1, Math.round(stageH * dpr));
            const ctx = canvas.getContext("2d");
            if (ctx) {
              if (canvas.width !== targetW || canvas.height !== targetH) {
                canvas.width = targetW;
                canvas.height = targetH;
                ctx.fillStyle = "#ffffff";
                ctx.fillRect(0, 0, targetW, targetH);
              }
              const drawW = Math.round(frame.width * dpr);
              const drawH = Math.round(frame.height * dpr);
              ctx.drawImage(bitmap, 0, 0, drawW, drawH);
            }
          }
        } finally {
          bitmap.close();
        }
      } catch {
        /* Ignore malformed or interrupted frame decode. */
      } finally {
        link.send({ type: "ack", sessionId: frame.sessionId });
        decoding = false;
        if (!disposed && latestPending) {
          const next = latestPending;
          latestPending = null;
          void renderFrame(next);
        }
      }
    };

    const detach = link.attachFrame(frame => {
      if (decoding) {
        if (latestPending) link.send({ type: "ack", sessionId: latestPending.sessionId });
        latestPending = frame;
        return;
      }
      void renderFrame(frame);
    });

    return () => {
      disposed = true;
      detach();
    };
  }, [link]);

  const toLogicalCoords = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const { width, height } = stageSizeRef.current;
    const x = Math.round(((clientX - rect.left) / rect.width) * width);
    const y = Math.round(((clientY - rect.top) / rect.height) * height);
    return {
      x: Math.max(0, Math.min(width, x)),
      y: Math.max(0, Math.min(height, y)),
    };
  };

  const handleStart = async () => {
    setStarting(true);
    setLocalError(null);
    try {
      await calls.invoke(StartBrowser, {}, { object: object.ref });
      imeRef.current?.focus({ preventScroll: true });
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      setStarting(false);
    }
  };

  const handleUrlSubmit = (event: FormEvent) => {
    event.preventDefault();
    const value = urlDraft.trim();
    if (!value) return;
    setLocalError(null);
    link.send({ type: "navigate", url: value });
    imeRef.current?.focus({ preventScroll: true });
  };

  const handleMouse = (action: "move" | "down" | "up", event: MouseEvent<HTMLCanvasElement>) => {
    if (status.state === "inactive" || status.state === "starting") return;
    if (action === "down") {
      imeRef.current?.focus({ preventScroll: true });
    }
    if (action === "move") {
      const now = performance.now();
      if (now - lastMoveRef.current < 16) return;
      lastMoveRef.current = now;
    }
    const coords = toLogicalCoords(event.clientX, event.clientY);
    if (!coords) return;
    link.send({
      type: "mouse",
      action,
      x: coords.x,
      y: coords.y,
      button: action === "move" ? undefined : cdpButton(event.button),
      buttons: event.buttons,
      clickCount: action === "move" ? 0 : Math.max(1, event.detail),
      modifiers: cdpModifiers(event),
    });
  };

  const handleWheel = (event: WheelEvent<HTMLCanvasElement>) => {
    if (status.state === "inactive" || status.state === "starting") return;
    event.stopPropagation();
    const coords = toLogicalCoords(event.clientX, event.clientY);
    if (!coords) return;
    link.send({
      type: "mouse",
      action: "wheel",
      x: coords.x,
      y: coords.y,
      deltaX: event.deltaX,
      deltaY: event.deltaY,
      modifiers: cdpModifiers(event),
    });
  };

  const handlePaste = (event: ClipboardEvent<HTMLInputElement>) => {
    if (status.state === "inactive" || status.state === "starting") return;
    const text = event.clipboardData.getData("text/plain");
    if (!text) return;
    event.preventDefault();
    event.stopPropagation();
    link.send({ type: "key", action: "insert", text });
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    event.stopPropagation();
    if (status.state === "inactive" || status.state === "starting") return;
    if (composingRef.current || event.nativeEvent.isComposing || event.key === "Process") return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "v") return;
    const printable = event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (
      event.key === "Tab" ||
      event.key === "Backspace" ||
      event.key === "ArrowUp" ||
      event.key === "ArrowDown" ||
      event.key === "ArrowLeft" ||
      event.key === "ArrowRight" ||
      event.key === " "
    ) {
      event.preventDefault();
    }
    link.send({
      type: "key",
      action: "down",
      key: event.key,
      code: event.code,
      text: printable ? event.key : event.key === "Enter" ? "\r" : undefined,
      keyCode: event.keyCode,
      modifiers: cdpModifiers(event),
    });
  };

  const handleKeyUp = (event: KeyboardEvent) => {
    event.stopPropagation();
    if (status.state === "inactive" || status.state === "starting") return;
    if (composingRef.current || event.nativeEvent.isComposing || event.key === "Process") return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "v") return;
    link.send({
      type: "key",
      action: "up",
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      modifiers: cdpModifiers(event),
    });
  };

  const isAlive = status.state === "ready" || status.state === "navigating";
  const errorText = end ? end.message ?? end.reason : localError ?? status.error;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-card text-foreground">
      <div className="nodrag nopan flex shrink-0 items-center gap-1 border-b bg-card-shell px-2 py-1.5" onKeyDown={e => e.stopPropagation()}>
        <IconButton
          size="icon-xs"
          disabled={!isAlive || !status.canGoBack}
          label={i18n.formatMessage(messages["card.back"])}
          onClick={() => link.send({ type: "nav", action: "back" })}
        >
          <ArrowLeft />
        </IconButton>
        <IconButton
          size="icon-xs"
          disabled={!isAlive || !status.canGoForward}
          label={i18n.formatMessage(messages["card.forward"])}
          onClick={() => link.send({ type: "nav", action: "forward" })}
        >
          <ArrowRight />
        </IconButton>
        <IconButton
          size="icon-xs"
          disabled={!isAlive}
          label={i18n.formatMessage(status.state === "navigating" ? messages["card.stop"] : messages["card.reload"])}
          onClick={() => link.send({ type: "nav", action: status.state === "navigating" ? "stop" : "reload" })}
        >
          {status.state === "navigating" ? <Square /> : <RotateCw />}
        </IconButton>

        <form className="flex min-w-0 flex-1" onSubmit={handleUrlSubmit}>
          <Input
            className="h-7 bg-background px-2 font-mono text-xs md:text-xs"
            value={urlDraft}
            spellCheck={false}
            placeholder={i18n.formatMessage(messages["card.urlPlaceholder"])}
            onFocus={() => setUrlFocused(true)}
            onBlur={() => setUrlFocused(false)}
            onChange={e => setUrlDraft(e.target.value)}
          />
        </form>
      </div>

      <div
        ref={stageRef}
        className="nodrag nopan relative min-h-0 flex-1 overflow-hidden bg-white outline-none select-none"
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
      >
        <input
          ref={imeRef}
          className="pointer-events-none absolute top-0 left-0 size-px opacity-0"
          aria-hidden="true"
          tabIndex={-1}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onPaste={handlePaste}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={event => {
            composingRef.current = false;
            const text = event.data;
            if (text) link.send({ type: "key", action: "insert", text });
            if (imeRef.current) imeRef.current.value = "";
          }}
        />
        <canvas
          ref={canvasRef}
          className="absolute inset-0 block size-full bg-white"
          onMouseMove={e => handleMouse("move", e)}
          onMouseDown={e => handleMouse("down", e)}
          onMouseUp={e => handleMouse("up", e)}
          onWheel={handleWheel}
          onContextMenu={e => e.preventDefault()}
        />

        {(status.state === "inactive" || status.state === "starting" || status.state === "error") && (
          <div className="absolute inset-0 flex items-center justify-center bg-card-shell p-5">
            <EmptyState
              icon={<Globe />}
              label={
                <span className="flex flex-col gap-1">
                  <span className="font-mono text-xs text-foreground break-all">{status.url || data.url}</span>
                  <span>
                    {status.state === "starting"
                      ? i18n.formatMessage(messages["card.starting"])
                      : !status.engineAvailable
                        ? i18n.formatMessage(messages["card.noEngineHint"])
                        : i18n.formatMessage(messages["card.inactiveHint"])}
                  </span>
                </span>
              }
              action={
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <StatefulButton
                    type="button"
                    size="sm"
                    busy={starting || status.state === "starting"}
                    disabled={!object.view.ready || !!end}
                    onClick={() => { void handleStart(); }}
                  >
                    <Play />
                    {i18n.formatMessage(messages["card.start"])}
                  </StatefulButton>
                  {!status.engineAvailable && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => settings.open(namespace.id, "browser")}
                    >
                      <Settings />
                      {i18n.formatMessage(messages["card.openSettings"])}
                    </Button>
                  )}
                </div>
              }
            />
          </div>
        )}
      </div>

      {errorText && (
        <Alert variant="destructive" className="shrink-0 rounded-none border-0 border-t px-3 py-2 text-xs">
          <AlertDescription className="text-xs break-words">{errorText}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}

export function BrowserConsolePanel({ data }: { data: BrowserResourceState }) {
  const object = useRendererObject();
  const calls = useRendererCalls();
  const i18n = useI18n();
  const { consoleEntries } = useBrowserLink(object, data);

  return (
    <div className="flex h-full min-h-0 flex-col bg-card text-foreground">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5">
        <span className="type-label tabular-nums">
          {i18n.formatMessage(messages["panel.console"])} ({consoleEntries.length})
        </span>
        <IconButton
          size="icon-xs"
          label={i18n.formatMessage(messages["panel.clear"])}
          disabled={consoleEntries.length === 0}
          onClick={() => { void calls.invoke(ClearBrowserLogs, { kind: "console" }, { object: object.ref }); }}
        >
          <Trash2 />
        </IconButton>
      </div>
      {consoleEntries.length === 0 ? (
        <EmptyState className="flex-1 p-4" icon={<Terminal />} label={i18n.formatMessage(messages["panel.emptyConsole"])} />
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="divide-y font-mono text-xs">
            {consoleEntries.map(entry => {
              const isErr = entry.level === "error" || entry.level === "pageerror";
              const isWarn = entry.level === "warning";
              return (
                <div
                  key={entry.id}
                  className={cn(
                    "flex items-baseline gap-2 px-3 py-1.5 break-words",
                    isErr && "bg-destructive-surface text-destructive",
                    isWarn && "text-warning",
                  )}
                >
                  <Badge
                    variant={isErr ? "destructive" : isWarn ? "warning" : "secondary"}
                    className="shrink-0 px-1.5 py-0 text-[10px] uppercase"
                  >
                    {entry.level}
                  </Badge>
                  <span className="min-w-0 flex-1">{entry.text}</span>
                </div>
              );
            })}
          </div>
        </ScrollArea>
      )}
    </div>
  );
}

export function BrowserNetworkPanel({ data }: { data: BrowserResourceState }) {
  const object = useRendererObject();
  const calls = useRendererCalls();
  const i18n = useI18n();
  const { networkEntries } = useBrowserLink(object, data);

  return (
    <div className="flex h-full min-h-0 flex-col bg-card text-foreground">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5">
        <span className="type-label tabular-nums">
          {i18n.formatMessage(messages["panel.network"])} ({networkEntries.length})
        </span>
        <IconButton
          size="icon-xs"
          label={i18n.formatMessage(messages["panel.clear"])}
          disabled={networkEntries.length === 0}
          onClick={() => { void calls.invoke(ClearBrowserLogs, { kind: "network" }, { object: object.ref }); }}
        >
          <Trash2 />
        </IconButton>
      </div>
      {networkEntries.length === 0 ? (
        <EmptyState className="flex-1 p-4" icon={<Network />} label={i18n.formatMessage(messages["panel.emptyNetwork"])} />
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="divide-y font-mono text-xs">
            {networkEntries.map(entry => {
              const failed = entry.error !== null || (entry.status !== null && entry.status >= 400);
              const badge = entry.error ? "ERR" : entry.status !== null ? String(entry.status) : "…";
              return (
                <div
                  key={entry.id}
                  className={cn(
                    "flex items-baseline gap-2 px-3 py-1.5 break-words",
                    failed && "bg-destructive-surface text-destructive",
                  )}
                >
                  <Badge
                    variant={failed ? "destructive" : "secondary"}
                    className="shrink-0 px-1.5 py-0 text-[10px] tabular-nums"
                  >
                    {entry.method} {badge}
                  </Badge>
                  <span className="min-w-0 flex-1">{entry.url}</span>
                  {entry.durationMs !== null && (
                    <span className="type-caption shrink-0 font-mono tabular-nums">{entry.durationMs}ms</span>
                  )}
                </div>
              );
            })}
          </div>
        </ScrollArea>
      )}
    </div>
  );
}
