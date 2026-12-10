import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeCanvasFit, mapClientToLogical, resolveViewportSelectionKey } from "./viewport-layout.ts";

describe("viewport-layout", () => {
  it("resolves toolbar selection keys for auto, built-in presets, and custom sizes", () => {
    assert.equal(resolveViewportSelectionKey("auto", { width: 390, height: 844 }), "auto");
    assert.equal(resolveViewportSelectionKey("fixed", { width: 390, height: 844 }), "mobile");
    assert.equal(resolveViewportSelectionKey("fixed", { width: 768, height: 1024 }), "tablet");
    assert.equal(resolveViewportSelectionKey("fixed", { width: 1280, height: 720 }), "desktop");
    assert.equal(resolveViewportSelectionKey("fixed", { width: 1440, height: 900 }), "custom");
  });

  it("fills stage 1:1 in auto mode and preserves aspect ratio without upscaling in fixed mode", () => {
    assert.deepEqual(
      computeCanvasFit("auto", { width: 640, height: 460 }, { width: 390, height: 844 }),
      { displayWidth: 640, displayHeight: 460, scale: 1, offsetX: 0, offsetY: 0 },
    );

    // Tall mobile viewport inside a 640x460 card -> constrained by height (460 - 32 = 428)
    const mobileFit = computeCanvasFit("fixed", { width: 640, height: 460 }, { width: 390, height: 844 });
    assert.ok(mobileFit.scale < 1);
    assert.equal(mobileFit.displayHeight, 428);
    assert.equal(mobileFit.displayWidth, Math.round(390 * (428 / 844)));
    assert.equal(mobileFit.offsetY, 16);
    assert.equal(mobileFit.offsetX, Math.floor((640 - mobileFit.displayWidth) / 2));

    // Smaller fixed viewport inside a large Detail Island -> never upscales past 100%
    const unscaled = computeCanvasFit("fixed", { width: 1600, height: 1200 }, { width: 390, height: 844 });
    assert.equal(unscaled.scale, 1);
    assert.equal(unscaled.displayWidth, 390);
    assert.equal(unscaled.displayHeight, 844);
    assert.equal(unscaled.offsetX, Math.floor((1600 - 390) / 2));
    assert.equal(unscaled.offsetY, Math.floor((1200 - 844) / 2));
  });

  it("maps scaled canvas client coordinates accurately into logical viewport pixels", () => {
    const rect = { left: 100, top: 50, width: 195, height: 422 }; // 50% scale of 390x844
    assert.deepEqual(mapClientToLogical(100, 50, rect, { width: 390, height: 844 }), { x: 0, y: 0 });
    assert.deepEqual(mapClientToLogical(197.5, 261, rect, { width: 390, height: 844 }), { x: 195, y: 422 });
    assert.deepEqual(mapClientToLogical(295, 472, rect, { width: 390, height: 844 }), { x: 390, y: 844 });
    // Out-of-bounds coordinates clamp cleanly
    assert.deepEqual(mapClientToLogical(50, 10, rect, { width: 390, height: 844 }), { x: 0, y: 0 });
    assert.equal(mapClientToLogical(100, 50, { left: 0, top: 0, width: 0, height: 100 }, { width: 390, height: 844 }), null);
  });
});
