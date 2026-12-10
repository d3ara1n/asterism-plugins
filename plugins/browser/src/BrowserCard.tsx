import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { ArrowLeft, ArrowRight, Globe, Network, Play, Power, RotateCw, Settings, Square, Terminal, Trash2 } from "lucide-react";
import {
  CardHeader,
  useI18n,
  useRendererApplication,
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
import { PREFERRED_VIDEO_CODECS } from "./driver.ts";
import { messages, namespace } from "./messages.ts";
import { useBrowserLink, type BrowserFrame, type BrowserVideoChunk } from "./browser-link.ts";

const STATE_TONES: Record<BrowserState, CardStatusTone> = {
  inactive: "neutral",
  starting: "progress",
  ready: "success",
  navigating: "progress",
  error: "error",
};

interface BrowserImageDecoder {
  decode(): Promise<{ image: VideoFrame }>;
  close(): void;
}
type ImageDecoderConstructor = new (init: { type: string; data: Uint8Array }) => BrowserImageDecoder;

let supportedDecoderCodecsPromise: Promise<readonly string[]> | null = null;

function probeSupportedDecoderCodecs(): Promise<readonly string[]> {
  if (supportedDecoderCodecsPromise) return supportedDecoderCodecsPromise;
  supportedDecoderCodecsPromise = (async () => {
    if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") {
      return [];
    }
    const supported: string[] = [];
    for (const codec of PREFERRED_VIDEO_CODECS) {
      try {
        const hw = await VideoDecoder.isConfigSupported({
          codec,
          hardwareAcceleration: "prefer-hardware",
          optimizeForLatency: true,
        });
        if (hw.supported) {
          supported.push(codec);
          continue;
        }
        const sw = await VideoDecoder.isConfigSupported({
          codec,
          hardwareAcceleration: "no-preference",
          optimizeForLatency: true,
        });
        if (sw.supported) supported.push(codec);
      } catch {
        /* Codec unsupported. */
      }
    }
    return supported;
  })();
  return supportedDecoderCodecsPromise;
}

function cdpModifiers(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
}

function cdpButton(button: number): "left" | "middle" | "right" {
  if (button === 1) return "middle";
  if (button === 2) return "right";
  return "left";
}

function editCommandsForKey(event: KeyboardEvent): readonly string[] | undefined {
  const primary = event.metaKey || event.ctrlKey;
  if (!primary || event.altKey) return undefined;
  const k = event.key.toLowerCase();
  if (k === "a" && !event.shiftKey) return ["selectAll"];
  if (k === "z") return event.shiftKey ? ["redo"] : ["undo"];
  if (k === "y" && !event.shiftKey) return ["redo"];
  return undefined;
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
  const app = useRendererApplication();
  const object = useRendererObject();
  const calls = useRendererCalls();
  const settings = useRendererSettings();
  const i18n = useI18n();
  const { link, status, cursor, ime, surfaceId, end } = useBrowserLink(object, data);
  const hasLiveSurface = Boolean(app.capabilities?.liveSurface && app.liveSurface);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imeRef = useRef<HTMLInputElement>(null);
  const stageSizeRef = useRef({ width: data.viewport.width, height: data.viewport.height, dpr: 1 });
  const statusStateRef = useRef<BrowserState>(status.state);
  statusStateRef.current = status.state;
  const composingRef = useRef(false);

  // rAF-coalesced pointer move & wheel buffers so high-rate trackpad/mouse streams stay smooth without IPC floods.
  const pendingMoveRef = useRef<{ x: number; y: number; buttons: number; modifiers: number } | null>(null);
  const moveRafRef = useRef(0);
  const pendingWheelRef = useRef<{ x: number; y: number; deltaX: number; deltaY: number; modifiers: number } | null>(null);
  const wheelRafRef = useRef(0);

  const [urlDraft, setUrlDraft] = useState(status.url || data.url);
  const [urlFocused, setUrlFocused] = useState(false);
  const [starting, setStarting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!urlFocused) setUrlDraft(status.url || data.url);
  }, [status.url, data.url, urlFocused]);

  // Bind Chromium's real viewport 1:1 to the container's unscaled layout dimensions (immune to React Flow canvas zoom)
  // and advertise hardware-accelerated WebCodecs decoder support.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let sentOnce = false;
    let lastW = 0;
    let lastH = 0;
    let lastDpr = 0;
    let codecs: readonly string[] = [];
    let codecsKey = "";

    const pushSize = (immediate: boolean) => {
      if (disposed) return;
      const w = Math.max(200, Math.round(stage.clientWidth));
      const h = Math.max(160, Math.round(stage.clientHeight));
      if (stage.clientWidth <= 0 || stage.clientHeight <= 0) return;
      const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
      stageSizeRef.current = { width: w, height: h, dpr };

      const nextCodecsKey = codecs.join(",");
      if (w === lastW && h === lastH && dpr === lastDpr && nextCodecsKey === codecsKey && sentOnce) return;
      const emit = () => {
        if (disposed) return;
        lastW = w;
        lastH = h;
        lastDpr = dpr;
        codecsKey = nextCodecsKey;
        sentOnce = true;
        link.send({ type: "viewer", width: w, height: h, dpr, active: true, codecs, liveSurface: hasLiveSurface });
      };

      if (timer) clearTimeout(timer);
      if (immediate || !sentOnce) {
        emit();
      } else {
        timer = setTimeout(emit, 60);
      }
    };

    pushSize(true);
    void probeSupportedDecoderCodecs().then(probed => {
      if (disposed) return;
      codecs = probed;
      pushSize(true);
    });

    const observer = new ResizeObserver(() => pushSize(false));
    observer.observe(stage);
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      observer.disconnect();
      link.send({ type: "viewer", width: 0, height: 0, dpr: 1, active: false, liveSurface: hasLiveSurface });
    };
  }, [link, hasLiveSurface]);

  // Tier 3 renderer: zero-copy GPU LiveSurface VideoFrame subscription on desktop hosts.
  useEffect(() => {
    if (!surfaceId || !hasLiveSurface || !app.liveSurface) return;
    const unsubscribe = app.liveSurface.subscribe(surfaceId, ({ frame, width, height }) => {
      try {
        drawSurfaceImage(frame, width, height);
      } finally {
        frame.close();
      }
    });
    // Request a fresh paint frame so static pages immediately render even after card <-> island swaps.
    link.send({ type: "refresh" });
    return unsubscribe;
  }, [app.liveSurface, hasLiveSurface, link, surfaceId]);

  const drawSurfaceImage = (source: CanvasImageSource, logicalW: number, logicalH: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { width: stageW, height: stageH, dpr } = stageSizeRef.current;
    const targetW = Math.max(1, Math.round(stageW * dpr));
    const targetH = Math.max(1, Math.round(stageH * dpr));
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return;
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, targetW, targetH);
    }
    const drawW = Math.round(logicalW * dpr);
    const drawH = Math.round(logicalH * dpr);
    ctx.drawImage(source, 0, 0, drawW, drawH);
  };

  // Tier 2 renderer: Hardware-accelerated WebCodecs VideoDecoder -> VideoFrame -> Canvas.
  useEffect(() => {
    if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") return;
    let disposed = false;
    let decoder: VideoDecoder | null = null;
    let configuredKey = "";
    let hasKeyFrame = false;
    let latestLogical = { width: 0, height: 0 };
    let lastKeyframeReq = 0;

    const resetDecoder = () => {
      if (decoder) {
        try { if (decoder.state !== "closed") decoder.close(); } catch { /* ignore */ }
        decoder = null;
      }
      configuredKey = "";
      hasKeyFrame = false;
    };

    const requestKeyFrameThrottled = () => {
      const now = performance.now();
      if (now - lastKeyframeReq < 350) return;
      lastKeyframeReq = now;
      link.send({ type: "keyframe" });
    };

    const handleVideoChunk = (chunk: BrowserVideoChunk) => {
      if (disposed) return;
      const specKey = `${chunk.codec}:${chunk.codedWidth}x${chunk.codedHeight}`;
      if (!decoder || decoder.state === "closed" || configuredKey !== specKey) {
        if (!chunk.key) {
          requestKeyFrameThrottled();
          return;
        }
        resetDecoder();
        const nextDecoder = new VideoDecoder({
          output(videoFrame) {
            try {
              if (!disposed) {
                drawSurfaceImage(videoFrame, latestLogical.width || videoFrame.displayWidth, latestLogical.height || videoFrame.displayHeight);
              }
            } finally {
              videoFrame.close();
            }
          },
          error() {
            resetDecoder();
            requestKeyFrameThrottled();
          },
        });
        try {
          nextDecoder.configure({
            codec: chunk.codec,
            codedWidth: chunk.codedWidth,
            codedHeight: chunk.codedHeight,
            hardwareAcceleration: "prefer-hardware",
            optimizeForLatency: true,
          });
          decoder = nextDecoder;
          configuredKey = specKey;
        } catch {
          try { nextDecoder.close(); } catch { /* ignore */ }
          return;
        }
      }

      if (!hasKeyFrame) {
        if (!chunk.key) {
          requestKeyFrameThrottled();
          return;
        }
        hasKeyFrame = true;
      }

      latestLogical = { width: chunk.width, height: chunk.height };
      try {
        decoder.decode(new EncodedVideoChunk({
          type: chunk.key ? "key" : "delta",
          timestamp: chunk.timestamp,
          data: chunk.data,
        }));
      } catch {
        resetDecoder();
        requestKeyFrameThrottled();
      }
    };

    const detach = link.attachVideo(handleVideoChunk);
    return () => {
      disposed = true;
      detach();
      resetDecoder();
    };
  }, [link]);

  // Tier 1 fallback renderer: zero-Blob ImageDecoder (when available) or off-main-thread createImageBitmap.
  useEffect(() => {
    let disposed = false;
    let decoding = false;
    let latestPending: BrowserFrame | null = null;
    const ImageDecoderApi = (globalThis as { ImageDecoder?: ImageDecoderConstructor }).ImageDecoder;

    const renderFrame = async (frame: BrowserFrame) => {
      decoding = true;
      try {
        const bytes = frame.data.byteOffset === 0 && frame.data.byteLength === frame.data.buffer.byteLength
          ? frame.data
          : frame.data.slice();

        if (ImageDecoderApi) {
          const dec = new ImageDecoderApi({ type: "image/jpeg", data: bytes });
          try {
            const { image } = await dec.decode();
            try {
              if (!disposed) drawSurfaceImage(image, frame.width, frame.height);
            } finally {
              image.close();
            }
          } finally {
            dec.close();
          }
        } else {
          const blob = new Blob([bytes.buffer as ArrayBuffer], { type: "image/jpeg" });
          const bitmap = await createImageBitmap(blob);
          try {
            if (!disposed) drawSurfaceImage(bitmap, frame.width, frame.height);
          } finally {
            bitmap.close();
          }
        }
      } catch {
        /* Ignore malformed or interrupted frame decode. */
      } finally {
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

  // Non-passive wheel listener with rAF coalescing and deltaMode normalization so scrolling never jitters the workbench.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const flushWheel = () => {
      wheelRafRef.current = 0;
      const queued = pendingWheelRef.current;
      pendingWheelRef.current = null;
      if (!queued) return;
      link.send({
        type: "mouse",
        action: "wheel",
        x: queued.x,
        y: queued.y,
        deltaX: queued.deltaX,
        deltaY: queued.deltaY,
        modifiers: queued.modifiers,
      });
    };

    const onWheel = (event: WheelEvent) => {
      const state = statusStateRef.current;
      if (state === "inactive" || state === "starting") return;
      event.preventDefault();
      event.stopPropagation();

      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const { width, height } = stageSizeRef.current;
      const x = Math.max(0, Math.min(width, Math.round(((event.clientX - rect.left) / rect.width) * width)));
      const y = Math.max(0, Math.min(height, Math.round(((event.clientY - rect.top) / rect.height) * height)));

      const scale = event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? height
          : 1;
      const dx = event.deltaX * scale;
      const dy = event.deltaY * scale;

      const existing = pendingWheelRef.current;
      if (existing) {
        existing.x = x;
        existing.y = y;
        existing.deltaX += dx;
        existing.deltaY += dy;
        existing.modifiers = cdpModifiers(event);
      } else {
        pendingWheelRef.current = { x, y, deltaX: dx, deltaY: dy, modifiers: cdpModifiers(event) };
      }
      if (!wheelRafRef.current) {
        wheelRafRef.current = requestAnimationFrame(flushWheel);
      }
    };

    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      canvas.removeEventListener("wheel", onWheel);
      if (wheelRafRef.current) {
        cancelAnimationFrame(wheelRafRef.current);
        wheelRafRef.current = 0;
      }
      pendingWheelRef.current = null;
    };
  }, [link]);

  // Cancel any pending pointer move rAF on unmount.
  useEffect(() => {
    return () => {
      if (moveRafRef.current) {
        cancelAnimationFrame(moveRafRef.current);
        moveRafRef.current = 0;
      }
      pendingMoveRef.current = null;
    };
  }, []);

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

  const flushPendingMove = () => {
    if (moveRafRef.current) {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = 0;
    }
    const move = pendingMoveRef.current;
    pendingMoveRef.current = null;
    if (!move) return;
    link.send({
      type: "mouse",
      action: "move",
      x: move.x,
      y: move.y,
      buttons: move.buttons,
      clickCount: 0,
      modifiers: move.modifiers,
    });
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

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (status.state === "inactive" || status.state === "starting") return;
    imeRef.current?.focus({ preventScroll: true });
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* Ignore synthetic pointer capture failures. */
    }
    flushPendingMove();
    const coords = toLogicalCoords(event.clientX, event.clientY);
    if (!coords) return;
    link.send({
      type: "mouse",
      action: "down",
      x: coords.x,
      y: coords.y,
      button: cdpButton(event.button),
      buttons: event.buttons,
      clickCount: Math.max(1, event.detail),
      modifiers: cdpModifiers(event),
    });
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (status.state === "inactive" || status.state === "starting") return;
    const coords = toLogicalCoords(event.clientX, event.clientY);
    if (!coords) return;
    pendingMoveRef.current = {
      x: coords.x,
      y: coords.y,
      buttons: event.buttons,
      modifiers: cdpModifiers(event),
    };
    if (!moveRafRef.current) {
      moveRafRef.current = requestAnimationFrame(flushPendingMove);
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (status.state === "inactive" || status.state === "starting") return;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      /* Ignore release errors. */
    }
    flushPendingMove();
    const coords = toLogicalCoords(event.clientX, event.clientY);
    if (!coords) return;
    link.send({
      type: "mouse",
      action: "up",
      x: coords.x,
      y: coords.y,
      button: cdpButton(event.button),
      buttons: event.buttons,
      clickCount: Math.max(1, event.detail),
      modifiers: cdpModifiers(event),
    });
  };

  const handlePointerLeave = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (status.state === "inactive" || status.state === "starting") return;
    if (event.buttons !== 0) return;
    flushPendingMove();
    link.send({
      type: "mouse",
      action: "move",
      x: -1,
      y: -1,
      buttons: 0,
      clickCount: 0,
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

    const primary = event.metaKey || event.ctrlKey;
    const lower = event.key.toLowerCase();
    // Let native paste fire onPaste -> Input.insertText.
    if (primary && !event.altKey && lower === "v") return;
    // Bridge copy & cut back to the host OS clipboard.
    if (primary && !event.altKey && !event.shiftKey && (lower === "c" || lower === "x")) {
      event.preventDefault();
      link.send({ type: "clipboard", action: lower === "c" ? "copy" : "cut" });
      return;
    }

    const commands = editCommandsForKey(event);
    // Never forward bare Meta presses or OS-level Meta chords (e.g. macOS Cmd+Shift+4 screenshot, Cmd+Q/W/H)
    // unless mapped to an explicit editing command above.
    if (!commands && (event.key === "Meta" || event.key === "OS" || event.metaKey)) return;

    const printable = event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (
      commands ||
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
      ...(commands ? { commands } : {}),
    });
  };

  const handleKeyUp = (event: KeyboardEvent) => {
    event.stopPropagation();
    if (status.state === "inactive" || status.state === "starting") return;
    if (composingRef.current || event.nativeEvent.isComposing || event.key === "Process") return;
    const primary = event.metaKey || event.ctrlKey;
    const lower = event.key.toLowerCase();
    if (primary && !event.altKey && (lower === "v" || lower === "c" || lower === "x")) return;
    if (event.key === "Meta" || event.key === "OS" || event.metaKey) return;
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
          className="pointer-events-none absolute opacity-0"
          style={{
            left: ime.active ? ime.x : 0,
            top: ime.active ? ime.y : 0,
            width: Math.max(1, ime.active ? Math.min(ime.width, 240) : 1),
            height: Math.max(1, ime.active ? ime.height : 1),
          }}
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
          style={{ cursor: isAlive ? cursor : "default" }}
          onPointerMove={handlePointerMove}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onPointerLeave={handlePointerLeave}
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
