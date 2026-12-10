# Browser (`@asterism-plugins/browser`)

A shared interactive Chromium page resource for Asterism. Each Browser resource represents one single web page backed by a lazily launched, plugin-shared persistent Chromium profile so logins, cookies, and storage persist across resources and restarts.

## Capabilities

- **Single-page resource**: One Browser resource equals one page. Popups (`target="_blank"` / `window.open`) redirect into the same page; JavaScript dialogs are captured and auto-dismissed unless handled by a tool call.
- **Lazy singleton + lease lifecycle**: Creating a Browser resource does not launch Chromium immediately. The first user start or agent tool call acquires a lease on the shared persistent `BrowserContext` (`<plugin.dir>/profile`). Closing the last open page (or detaching all active pages) releases the lease and shuts down Chromium cleanly. Open pages publish Asterism's `instance` activity indicator.
- **Tiered zero-copy & hardware-accelerated streaming**: On desktop hosts exposing `@asterism-app/sdk`'s `WebSurfaces` + `LiveSurface`, renders offscreen Chromium pages via zero-copy GPU `VideoFrame` delivery with zero external browser download (and streams encoded frames simultaneously if a Web Access viewer joins). When using a custom browser binary or a host without offscreen surfaces, automatically falls back to Tier 2 hardware WebCodecs H.264/VP9/VP8 streaming (`chrome.tabCapture` → `VideoEncoder` → loopback binary WebSocket → `VideoDecoder`) and Tier 1 pipelined adaptive-quality CDP `Page.startScreencast`.
- **Near-native input & 1:1 adaptive viewport**: Synchronizes live CSS cursor styles, uses `PointerEvent` + pointer capture and `rAF`-coalesced move/wheel forwarding, bridges `Cmd/Ctrl+C`/`X`/`V`/`A`/`Z` clipboard & edit shortcuts, and anchors CJK IME candidate positioning to the focused editable element. The real Chromium viewport matches the mounted card or Detail Island stage dimensions 1:1 (using unscaled layout pixels so zooming the canvas never reflows the page).
- **Auxiliary panels**: Built-in Console and Network panels attached to the card/island.
- **Settings page**: Download/reinstall/remove managed Chromium into `<plugin.cacheDir>/browsers` (with optional mirror URL), configure a custom browser binary or isolated system Chrome/Edge fallback, inspect active page leases and profile disk size, and clear browsing data.
- **Model tools**: Implements shared `read` (semantic ARIA/DOM snapshot with `[eN]` refs, plain text, console logs, network logs), `see` (viewport or full-page PNG screenshot), `wait` (load state, selector, text, or URL), plus `browser_navigate`, `browser_act`, and `browser_eval`.

## Local verification in Asterism

1. From the `asterism-plugins` root, run `npm install`, `npm run typecheck`, `npm test`, and `npm run build`.
2. In Asterism Plugin Settings, add `plugins/browser` and restart Asterism.
3. Open **Settings → Browser** to verify detected engine status, or click **Download Chromium** to install a managed Chromium binary into the plugin cache directory.
4. Create a **Browser** resource from the workbench menu (or drop an `http://` / `https://` URL onto the canvas), start the page, interact with it in both the canvas card and Detail Island, and inspect the Console and Network panels.
5. Link the Browser resource to an Agent and verify `browser_navigate`, `read`, `see`, `browser_act`, `wait`, and `browser_eval`.
6. Log in to a site in one Browser resource, create a second Browser resource for the same site, and verify the session persists across resources and after closing/reopening pages.
