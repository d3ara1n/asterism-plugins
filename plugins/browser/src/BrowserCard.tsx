import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Copy,
  Globe,
  Monitor,
  Moon,
  Network,
  Play,
  Power,
  RotateCw,
  Settings,
  Smartphone,
  Square,
  Sun,
  Tablet,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner,
  StatefulButton,
  cn,
  commonMessages,
} from "@asterism-app/sdk/ui";
import {
  ClearBrowserLogs,
  CloseBrowser,
  EvalConsole,
  GetNetworkDetail,
  StartBrowser,
  VIEWPORT_PRESETS,
  type BrowserResourceState,
  type BrowserState,
  type ColorScheme,
  type NetworkDetail,
  type Viewport,
  type ViewportPresetId,
} from "./contract.ts";
import { PREFERRED_VIDEO_CODECS } from "./driver.ts";
import { messages, namespace } from "./messages.ts";
import { useBrowserLink, type BrowserFrame, type BrowserVideoChunk } from "./browser-link.ts";
import { computeCanvasFit, mapClientToLogical, resolveViewportSelectionKey } from "./viewport-layout.ts";
import styles from "./browser.module.css";

const STATE_TONES: Record<BrowserState, CardStatusTone> = {
  inactive: "neutral",
  starting: "progress",
  ready: "success",
  navigating: "progress",
  error: "error",
};

const NEXT_COLOR_SCHEME: Record<ColorScheme, ColorScheme> = {
  "no-preference": "light",
  light: "dark",
  dark: "no-preference",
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

  const url = status.url || data.url;
  const summaryText = status.title && status.title !== url ? `${status.title} · ${url}` : url;

  return (
    <CardHeader
      status={status.state === "inactive" ? undefined : {
        tone: STATE_TONES[status.state],
        label: i18n.formatMessage(messages[`state.${status.state}`]),
      }}
      summary={<bdi className={styles.mono}>{summaryText}</bdi>}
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
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: data.viewport.width,
    height: data.viewport.height,
  });
  const stageSizeRef = useRef({ width: data.viewport.width, height: data.viewport.height, dpr: typeof window !== "undefined" ? Math.max(1, Math.min(3, window.devicePixelRatio || 1)) : 1 });
  const viewportModeRef = useRef(status.viewportMode);
  viewportModeRef.current = status.viewportMode;
  const fixedViewportRef = useRef<Viewport>(status.viewport);
  fixedViewportRef.current = status.viewport;
  const getLogicalViewport = (): Viewport =>
    viewportModeRef.current === "fixed"
      ? fixedViewportRef.current
      : { width: stageSizeRef.current.width, height: stageSizeRef.current.height };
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
  const [dismissedDialog, setDismissedDialog] = useState<string | null>(null);

  useEffect(() => {
    if (!urlFocused) setUrlDraft(status.url || data.url);
  }, [status.url, data.url, urlFocused]);

  const canvasFit = useMemo(
    () => computeCanvasFit(status.viewportMode, stageSize, status.viewport),
    [status.viewportMode, stageSize, status.viewport],
  );

  // Track stage container's unscaled layout dimensions (immune to React Flow canvas zoom),
  // gate active streaming on document + viewport visibility, and advertise hardware-accelerated WebCodecs support.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const viewerId = Symbol("browser-viewer");
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let sentOnce = false;
    let lastW = 0;
    let lastH = 0;
    let lastDpr = 0;
    let lastActive = false;
    let docVisible = typeof document === "undefined" || document.visibilityState === "visible";
    let inView = true;
    let codecs: readonly string[] = [];
    let codecsKey = "";

    const pushSize = (immediate: boolean) => {
      if (disposed) return;
      const rawW = stage.clientWidth;
      const rawH = stage.clientHeight;
      if (rawW <= 0 || rawH <= 0) {
        if (lastActive || !sentOnce) {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          lastActive = false;
          sentOnce = true;
          link.updateViewer(viewerId, { width: 0, height: 0, dpr: 1, active: false, codecs: [], liveSurface: hasLiveSurface });
        }
        return;
      }
      const w = Math.max(200, Math.round(rawW));
      const h = Math.max(160, Math.round(rawH));
      const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
      stageSizeRef.current = { width: w, height: h, dpr };
      setStageSize(prev => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));

      const nextActive = docVisible && inView;
      const nextCodecsKey = codecs.join(",");
      if (nextActive === lastActive && w === lastW && h === lastH && dpr === lastDpr && nextCodecsKey === codecsKey && sentOnce) return;
      const emit = () => {
        if (disposed) return;
        const active = docVisible && inView && stage.clientWidth > 0 && stage.clientHeight > 0;
        lastW = w;
        lastH = h;
        lastDpr = dpr;
        lastActive = active;
        codecsKey = nextCodecsKey;
        sentOnce = true;
        link.updateViewer(viewerId, { width: w, height: h, dpr, active, codecs, liveSurface: hasLiveSurface });
      };

      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (immediate || !sentOnce || nextActive !== lastActive) {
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

    const onVisibilityChange = () => {
      docVisible = document.visibilityState === "visible";
      pushSize(true);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    let intersectionObserver: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined") {
      intersectionObserver = new IntersectionObserver(entries => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        const nextInView = entry.isIntersecting;
        if (nextInView === inView) return;
        inView = nextInView;
        pushSize(true);
      });
      intersectionObserver.observe(stage);
    }

    const observer = new ResizeObserver(() => pushSize(false));
    observer.observe(stage);
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      intersectionObserver?.disconnect();
      observer.disconnect();
      link.updateViewer(viewerId, { width: 0, height: 0, dpr: 1, active: false, codecs: [], liveSurface: hasLiveSurface });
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
    link.send({ type: "refresh" });
    return unsubscribe;
  }, [app.liveSurface, hasLiveSurface, link, surfaceId]);

  const drawSurfaceImage = (source: CanvasImageSource, logicalW: number, logicalH: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = stageSizeRef.current.dpr;
    const vp = getLogicalViewport();
    const targetW = Math.max(1, Math.round(vp.width * dpr));
    const targetH = Math.max(1, Math.round(vp.height * dpr));
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return;
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, targetW, targetH);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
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

  // Non-passive wheel listener with rAF coalescing and deltaMode normalization.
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

      const vp = getLogicalViewport();
      const coords = mapClientToLogical(event.clientX, event.clientY, canvas.getBoundingClientRect(), vp);
      if (!coords) return;

      const scale = event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? vp.height
          : 1;
      const dx = event.deltaX * scale;
      const dy = event.deltaY * scale;

      const existing = pendingWheelRef.current;
      if (existing) {
        existing.x = coords.x;
        existing.y = coords.y;
        existing.deltaX += dx;
        existing.deltaY += dy;
        existing.modifiers = cdpModifiers(event);
      } else {
        pendingWheelRef.current = { x: coords.x, y: coords.y, deltaX: dx, deltaY: dy, modifiers: cdpModifiers(event) };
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
    return mapClientToLogical(clientX, clientY, canvas.getBoundingClientRect(), getLogicalViewport());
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

  const handleViewportChange = (value: string) => {
    if (value === "auto") {
      link.send({ type: "viewport-mode", mode: "auto" });
      return;
    }
    const preset = VIEWPORT_PRESETS[value as ViewportPresetId];
    if (preset) {
      link.send({
        type: "viewport-mode",
        mode: "fixed",
        width: preset.width,
        height: preset.height,
        mobile: preset.mobile,
        dpr: preset.dpr,
      });
    }
  };

  const handleToggleColorScheme = () => {
    link.send({ type: "color-scheme", colorScheme: NEXT_COLOR_SCHEME[status.colorScheme] });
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
    if (primary && !event.altKey && lower === "v") return;
    if (primary && !event.altKey && !event.shiftKey && (lower === "c" || lower === "x")) {
      event.preventDefault();
      link.send({ type: "clipboard", action: lower === "c" ? "copy" : "cut" });
      return;
    }

    const commands = editCommandsForKey(event);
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
  const viewportKey = resolveViewportSelectionKey(status.viewportMode, status.viewport);
  const showDialogBanner = Boolean(status.lastDialog && status.lastDialog !== dismissedDialog);

  const colorSchemeLabel = status.colorScheme === "dark"
    ? i18n.formatMessage(messages["card.colorSchemeDark"])
    : status.colorScheme === "light"
      ? i18n.formatMessage(messages["card.colorSchemeLight"])
      : i18n.formatMessage(messages["card.colorSchemeAuto"]);

  return (
    <div className={styles.cardRoot}>
      <div className={cn("nodrag nopan", styles.toolbar)} onKeyDown={e => e.stopPropagation()}>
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
          tooltip={status.state === "navigating"
            ? i18n.formatMessage(messages["card.stop"])
            : `${i18n.formatMessage(messages["card.reload"])} (Shift: ${i18n.formatMessage(messages["card.hardReload"])})`}
          onClick={event => link.send({
            type: "nav",
            action: status.state === "navigating" ? "stop" : "reload",
            ...(event.shiftKey ? { ignoreCache: true } : {}),
          })}
        >
          {status.state === "navigating" ? <Square /> : <RotateCw />}
        </IconButton>

        <form className={styles.urlForm} onSubmit={handleUrlSubmit}>
          <Input
            className={styles.urlInput}
            value={urlDraft}
            spellCheck={false}
            placeholder={i18n.formatMessage(messages["card.urlPlaceholder"])}
            onFocus={() => setUrlFocused(true)}
            onBlur={() => setUrlFocused(false)}
            onChange={e => setUrlDraft(e.target.value)}
          />
        </form>

        <Select value={viewportKey} onValueChange={handleViewportChange}>
          <SelectTrigger
            size="sm"
            aria-label={i18n.formatMessage(messages["card.viewportLabel"])}
            className={styles.viewportTrigger}
          >
            {viewportKey === "mobile" ? (
              <Smartphone size={14} className={styles.viewportIcon} />
            ) : viewportKey === "tablet" ? (
              <Tablet size={14} className={styles.viewportIcon} />
            ) : (
              <Monitor size={14} className={styles.viewportIcon} />
            )}
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            <SelectItem value="auto">{i18n.formatMessage(messages["card.viewportAuto"])}</SelectItem>
            <SelectItem value="mobile">{i18n.formatMessage(messages["card.viewportMobile"])}</SelectItem>
            <SelectItem value="tablet">{i18n.formatMessage(messages["card.viewportTablet"])}</SelectItem>
            <SelectItem value="desktop">{i18n.formatMessage(messages["card.viewportDesktop"])}</SelectItem>
            {viewportKey === "custom" && (
              <SelectItem value="custom">
                {i18n.formatMessage(messages["card.viewportCustom"], {
                  width: status.viewport.width,
                  height: status.viewport.height,
                })}
              </SelectItem>
            )}
          </SelectContent>
        </Select>

        <IconButton
          size="icon-xs"
          label={colorSchemeLabel}
          tooltip={colorSchemeLabel}
          onClick={handleToggleColorScheme}
        >
          {status.colorScheme === "dark" ? <Moon /> : status.colorScheme === "light" ? <Sun /> : <Monitor />}
        </IconButton>
      </div>

      <div
        ref={stageRef}
        className={cn(
          "nodrag nopan",
          styles.stage,
          status.viewportMode === "fixed" && styles.stageFixed,
        )}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
      >
        {status.state === "navigating" && (
          <div className={styles.navProgressTrack}>
            <div className={styles.navProgressBar} />
          </div>
        )}

        <input
          ref={imeRef}
          className={styles.imeProxy}
          style={{
            left: ime.active ? Math.round(canvasFit.offsetX + ime.x * canvasFit.scale) : 0,
            top: ime.active ? Math.round(canvasFit.offsetY + ime.y * canvasFit.scale) : 0,
            width: Math.max(1, ime.active ? Math.round(Math.min(ime.width, 240) * canvasFit.scale) : 1),
            height: Math.max(1, ime.active ? Math.round(ime.height * canvasFit.scale) : 1),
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
          className={cn(
            styles.canvas,
            status.viewportMode === "fixed" && styles.canvasFixed,
          )}
          style={{
            left: status.viewportMode === "fixed" ? canvasFit.offsetX : 0,
            top: status.viewportMode === "fixed" ? canvasFit.offsetY : 0,
            width: status.viewportMode === "fixed" ? canvasFit.displayWidth : "100%",
            height: status.viewportMode === "fixed" ? canvasFit.displayHeight : "100%",
            cursor: isAlive ? cursor : "default",
          }}
          onPointerMove={handlePointerMove}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onPointerLeave={handlePointerLeave}
          onContextMenu={e => e.preventDefault()}
        />

        {status.viewportMode === "fixed" && isAlive && (
          <div className={styles.viewportBadge}>
            {status.viewport.width}×{status.viewport.height} · {Math.round(canvasFit.scale * 100)}%
          </div>
        )}

        {(status.state === "inactive" || status.state === "starting" || status.state === "error") && (
          <div className={styles.stageOverlay}>
            <EmptyState
              icon={<Globe />}
              label={
                <span className={styles.overlayLabelStack}>
                  <span className={styles.overlayUrl}>{status.url || data.url}</span>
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
                <div className={styles.overlayActions}>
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

      {showDialogBanner && status.lastDialog && (
        <div className={styles.dialogBanner}>
          <span className={styles.dialogBannerText}>
            {i18n.formatMessage(messages["card.dialogNotice"], { dialog: status.lastDialog })}
          </span>
          <IconButton
            size="icon-xs"
            label={i18n.formatMessage(messages["card.dismiss"])}
            onClick={() => setDismissedDialog(status.lastDialog)}
          >
            <X />
          </IconButton>
        </div>
      )}

      {errorText && (
        <Alert variant="destructive" className={styles.errorAlert}>
          <AlertDescription className={styles.errorAlertText}>{errorText}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}

type ConsoleFilter = "all" | "errors" | "warnings";

export function BrowserConsolePanel({ data }: { data: BrowserResourceState }) {
  const object = useRendererObject();
  const calls = useRendererCalls();
  const i18n = useI18n();
  const { consoleEntries, status } = useBrowserLink(object, data);

  const [levelFilter, setLevelFilter] = useState<ConsoleFilter>("all");
  const [query, setQuery] = useState("");
  const [expr, setExpr] = useState("");
  const [running, setRunning] = useState(false);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return consoleEntries.filter(entry => {
      if (levelFilter === "errors" && entry.level !== "error" && entry.level !== "pageerror") return false;
      if (levelFilter === "warnings" && entry.level !== "warning" && entry.level !== "error" && entry.level !== "pageerror") return false;
      if (q) {
        const hay = `${entry.level} ${entry.text} ${entry.location ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [consoleEntries, levelFilter, query]);

  const handleEval = async (event: FormEvent) => {
    event.preventDefault();
    const code = expr.trim();
    if (!code || running) return;
    setRunning(true);
    setExpr("");
    try {
      await calls.invoke(EvalConsole, { expression: code }, { object: object.ref });
    } catch {
      /* Error is pushed into consoleEntries. */
    } finally {
      setRunning(false);
    }
  };

  const isAlive = status.state === "ready" || status.state === "navigating";

  return (
    <div className={styles.panelRoot}>
      <div className={styles.panelHeader}>
        <div className={styles.filterGroup}>
          {(["all", "errors", "warnings"] as const).map(kind => (
            <Button
              key={kind}
              type="button"
              size="xs"
              variant={levelFilter === kind ? "selected" : "ghost"}
              onClick={() => setLevelFilter(kind)}
            >
              {i18n.formatMessage(
                kind === "all"
                  ? messages["panel.filterAll"]
                  : kind === "errors"
                    ? messages["panel.filterErrors"]
                    : messages["panel.filterWarnings"],
              )}
              {kind === "errors" && status.errorCount > 0 && (
                <span className={styles.errorCount}>({status.errorCount})</span>
              )}
            </Button>
          ))}
        </div>
        <div className={styles.panelTools}>
          <Input
            className={styles.panelSearch}
            value={query}
            placeholder={i18n.formatMessage(messages["panel.searchPlaceholder"])}
            onChange={e => setQuery(e.target.value)}
          />
          <IconButton
            size="icon-xs"
            label={i18n.formatMessage(messages["panel.clear"])}
            disabled={consoleEntries.length === 0}
            onClick={() => { void calls.invoke(ClearBrowserLogs, { kind: "console" }, { object: object.ref }); }}
          >
            <Trash2 />
          </IconButton>
        </div>
      </div>

      {consoleEntries.length === 0 ? (
        <EmptyState className={styles.panelEmpty} icon={<Terminal />} label={i18n.formatMessage(messages["panel.emptyConsole"])} />
      ) : filtered.length === 0 ? (
        <EmptyState className={styles.panelEmpty} icon={<Terminal />} label={i18n.formatMessage(messages["panel.noMatches"])} />
      ) : (
        <ScrollArea className={styles.panelScroll}>
          <div className={styles.logList}>
            {filtered.map(entry => {
              const isErr = entry.level === "error" || entry.level === "pageerror";
              const isWarn = entry.level === "warning";
              const time = new Date(entry.timestamp).toISOString().slice(11, 19);
              return (
                <div
                  key={entry.id}
                  className={cn(
                    styles.consoleRow,
                    isErr && styles.rowError,
                    isWarn && styles.rowWarning,
                  )}
                >
                  <span className={cn("type-caption", styles.shrinkTabular)}>{time}</span>
                  <Badge
                    variant={isErr ? "destructive" : isWarn ? "warning" : "secondary"}
                    className={styles.levelBadge}
                  >
                    {entry.level}
                  </Badge>
                  <div className={styles.consoleMessage}>
                    <div className={styles.consoleText}>{entry.text}</div>
                    {entry.location && (
                      <div className={cn("type-caption", styles.consoleLocation)}>{entry.location}</div>
                    )}
                  </div>
                  <IconButton
                    size="icon-xs"
                    className={styles.copyButton}
                    label={i18n.formatMessage(messages["panel.copy"])}
                    onClick={() => { void navigator.clipboard?.writeText(entry.text).catch(() => {}); }}
                  >
                    <Copy />
                  </IconButton>
                </div>
              );
            })}
          </div>
        </ScrollArea>
      )}

      <form className={styles.evalForm} onSubmit={handleEval}>
        <span className={styles.evalPrompt}>&gt;</span>
        <Input
          className={styles.urlInput}
          value={expr}
          spellCheck={false}
          disabled={!isAlive || running}
          placeholder={i18n.formatMessage(messages["panel.evalPlaceholder"])}
          onChange={e => setExpr(e.target.value)}
        />
      </form>
    </div>
  );
}

type NetworkFilter = "all" | "fetch" | "errors";

export function BrowserNetworkPanel({ data }: { data: BrowserResourceState }) {
  const object = useRendererObject();
  const calls = useRendererCalls();
  const i18n = useI18n();
  const { networkEntries, status } = useBrowserLink(object, data);

  const [kindFilter, setKindFilter] = useState<NetworkFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<NetworkDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return networkEntries.filter(entry => {
      if (kindFilter === "fetch" && entry.resourceType !== "fetch" && entry.resourceType !== "xhr") return false;
      if (kindFilter === "errors" && (entry.error === null || entry.error === "net::ERR_ABORTED") && (entry.status === null || entry.status < 400)) return false;
      if (q) {
        const hay = `${entry.method} ${entry.status ?? ""} ${entry.resourceType} ${entry.url} ${entry.error ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [networkEntries, kindFilter, query]);

  const toggleSelect = async (id: number) => {
    if (selectedId === id) {
      setSelectedId(null);
      setDetail(null);
      return;
    }
    setSelectedId(id);
    setDetail(null);
    setLoadingDetail(true);
    try {
      const fetched = await calls.invoke(GetNetworkDetail, { id }, { object: object.ref });
      setDetail(fetched);
    } catch {
      setDetail(null);
    } finally {
      setLoadingDetail(false);
    }
  };

  return (
    <div className={styles.panelRoot}>
      <div className={styles.panelHeader}>
        <div className={styles.filterGroup}>
          {(["all", "fetch", "errors"] as const).map(kind => (
            <Button
              key={kind}
              type="button"
              size="xs"
              variant={kindFilter === kind ? "selected" : "ghost"}
              onClick={() => setKindFilter(kind)}
            >
              {i18n.formatMessage(
                kind === "all"
                  ? messages["panel.filterAll"]
                  : kind === "fetch"
                    ? messages["panel.filterFetch"]
                    : messages["panel.filterErrors"],
              )}
              {kind === "errors" && status.networkErrorCount > 0 && (
                <span className={styles.errorCount}>({status.networkErrorCount})</span>
              )}
            </Button>
          ))}
        </div>
        <div className={styles.panelTools}>
          <Input
            className={styles.panelSearch}
            value={query}
            placeholder={i18n.formatMessage(messages["panel.searchPlaceholder"])}
            onChange={e => setQuery(e.target.value)}
          />
          <IconButton
            size="icon-xs"
            label={i18n.formatMessage(messages["panel.clear"])}
            disabled={networkEntries.length === 0}
            onClick={() => {
              setSelectedId(null);
              setDetail(null);
              void calls.invoke(ClearBrowserLogs, { kind: "network" }, { object: object.ref });
            }}
          >
            <Trash2 />
          </IconButton>
        </div>
      </div>

      {networkEntries.length === 0 ? (
        <EmptyState className={styles.panelEmpty} icon={<Network />} label={i18n.formatMessage(messages["panel.emptyNetwork"])} />
      ) : filtered.length === 0 ? (
        <EmptyState className={styles.panelEmpty} icon={<Network />} label={i18n.formatMessage(messages["panel.noMatches"])} />
      ) : (
        <ScrollArea className={styles.panelScroll}>
          <div className={styles.logList}>
            {filtered.map(entry => {
              const aborted = entry.error === "net::ERR_ABORTED";
              const failed = (!aborted && entry.error !== null) || (entry.status !== null && entry.status >= 400);
              const badge = aborted ? "ABORT" : entry.error ? "ERR" : entry.status !== null ? String(entry.status) : "…";
              const expanded = selectedId === entry.id;
              return (
                <div key={entry.id}>
                  <button
                    type="button"
                    className={cn(
                      styles.networkRowButton,
                      failed && styles.networkRowButtonError,
                    )}
                    onClick={() => { void toggleSelect(entry.id); }}
                  >
                    {expanded ? <ChevronDown size={12} className={styles.networkChevron} /> : <ChevronRight size={12} className={styles.networkChevron} />}
                    <span className={cn("type-caption", styles.shrinkTabular)}>#{entry.id}</span>
                    <Badge
                      variant={failed ? "destructive" : "secondary"}
                      className={styles.methodBadge}
                    >
                      {entry.method} {badge}
                    </Badge>
                    <span className={styles.networkUrl}>
                      {entry.url}
                      {entry.error && <span className={styles.networkErrorNote}>({entry.error})</span>}
                    </span>
                    <span className={cn("type-caption", styles.shrink)}>{entry.resourceType}</span>
                    {entry.durationMs !== null && (
                      <span className={cn("type-caption", styles.shrinkTabular)}>{entry.durationMs}ms</span>
                    )}
                  </button>

                  {expanded && (
                    <div className={styles.networkDetail}>
                      {loadingDetail ? (
                        <div className={cn("type-caption", styles.detailLoading)}>
                          <Spinner />
                          <span>{i18n.formatMessage(messages["panel.loadingDetail"])}</span>
                        </div>
                      ) : detail ? (
                        <>
                          {Object.keys(detail.requestHeaders).length > 0 && (
                            <DetailBlock
                              title={i18n.formatMessage(messages["panel.requestHeaders"])}
                              content={Object.entries(detail.requestHeaders).map(([k, v]) => `${k}: ${v}`).join("\n")}
                            />
                          )}
                          {detail.requestBody && (
                            <DetailBlock
                              title={i18n.formatMessage(messages["panel.requestBody"])}
                              content={detail.requestBody}
                            />
                          )}
                          {Object.keys(detail.responseHeaders).length > 0 && (
                            <DetailBlock
                              title={i18n.formatMessage(messages["panel.responseHeaders"])}
                              content={Object.entries(detail.responseHeaders).map(([k, v]) => `${k}: ${v}`).join("\n")}
                            />
                          )}
                          <DetailBlock
                            title={i18n.formatMessage(messages["panel.responseBody"])}
                            content={detail.responseBody || i18n.formatMessage(messages["panel.noBody"])}
                          />
                        </>
                      ) : null}
                    </div>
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

function DetailBlock({ title, content }: { title: string; content: string }) {
  return (
    <div className={styles.detailBlock}>
      <div className={cn("type-caption", styles.detailTitle)}>{title}</div>
      <pre className={styles.detailPre}>
        {content}
      </pre>
    </div>
  );
}
