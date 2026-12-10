import type { Viewport, ViewportMode, ViewportPreset, ViewportPresetId } from "./contract.ts";

export const VIEWPORT_PRESETS: Readonly<Record<ViewportPresetId, ViewportPreset>> = {
  mobile: { id: "mobile", width: 390, height: 844, mobile: true, dpr: 2 },
  tablet: { id: "tablet", width: 768, height: 1024, mobile: true, dpr: 2 },
  desktop: { id: "desktop", width: 1280, height: 720, mobile: false, dpr: 2 },
};

export type ViewportSelectionKey = "auto" | ViewportPresetId | "custom";

export interface CanvasFit {
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly scale: number;
  readonly offsetX: number;
  readonly offsetY: number;
}

const FIXED_STAGE_PADDING = 16;

/** Derive the current toolbar selector key from viewportMode and logical dimensions. */
export function resolveViewportSelectionKey(mode: ViewportMode, viewport: Viewport): ViewportSelectionKey {
  if (mode === "auto") return "auto";
  for (const preset of Object.values(VIEWPORT_PRESETS)) {
    if (viewport.width === preset.width && viewport.height === preset.height) {
      return preset.id;
    }
  }
  return "custom";
}

/**
 * Compute CSS layout box for the rendered browser canvas inside its stage container.
 * - In "auto" mode, the canvas fills the stage 1:1 with scale 1.
 * - In "fixed" mode, the canvas preserves the logical viewport's aspect ratio, fitting
 *   inside the padded stage without upscaling above 100%, centered horizontally and vertically.
 */
export function computeCanvasFit(
  mode: ViewportMode,
  stage: { width: number; height: number },
  viewport: Viewport,
): CanvasFit {
  const sw = Math.max(1, stage.width);
  const sh = Math.max(1, stage.height);
  if (mode === "auto") {
    return { displayWidth: sw, displayHeight: sh, scale: 1, offsetX: 0, offsetY: 0 };
  }
  const vw = Math.max(1, viewport.width);
  const vh = Math.max(1, viewport.height);
  const availW = Math.max(1, sw - FIXED_STAGE_PADDING * 2);
  const availH = Math.max(1, sh - FIXED_STAGE_PADDING * 2);
  const scale = Math.min(1, availW / vw, availH / vh);
  const displayWidth = Math.max(1, Math.round(vw * scale));
  const displayHeight = Math.max(1, Math.round(vh * scale));
  const offsetX = Math.max(0, Math.floor((sw - displayWidth) / 2));
  const offsetY = Math.max(0, Math.floor((sh - displayHeight) / 2));
  return { displayWidth, displayHeight, scale, offsetX, offsetY };
}

/** Map a client pointer coordinate relative to the canvas bounding rect into logical viewport CSS pixels. */
export function mapClientToLogical(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  viewport: Viewport,
): { x: number; y: number } | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  const rawX = Math.round(((clientX - rect.left) / rect.width) * viewport.width);
  const rawY = Math.round(((clientY - rect.top) / rect.height) * viewport.height);
  return {
    x: Math.max(0, Math.min(viewport.width, rawX)),
    y: Math.max(0, Math.min(viewport.height, rawY)),
  };
}
