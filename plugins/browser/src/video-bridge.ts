import { createHash, generateKeyPairSync, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { Duplex } from "node:stream";
import { join } from "node:path";
import type { BrowserContext, Worker } from "playwright-core";
import { PREFERRED_VIDEO_CODECS, type VideoCodecId, type VideoChunkPacket } from "./driver.ts";

const PACKET_VERSION = 1;
const PACKET_HEADER_BYTES = 22;
const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** Ensure pixel dimensions are positive even integers (required by H.264 YUV 4:2:0 encoders). */
export function alignEven(value: number, min = 200, max = 3840): number {
  const clamped = Math.max(min, Math.min(max, Math.round(value)));
  return clamped % 2 === 0 ? clamped : Math.min(max, clamped + 1);
}

/** Derive Chromium's deterministic 32-char a-p extension ID from a DER SPKI public key. */
export function deriveExtensionId(spkiDer: Buffer): string {
  const digest = createHash("sha256").update(spkiDer).digest();
  let id = "";
  for (let i = 0; i < 16; i++) {
    const byte = digest[i]!;
    id += String.fromCharCode(97 + (byte >> 4));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

export interface DecodedVideoPacket extends VideoChunkPacket {
  tabId: number;
}

/** Encode a VideoChunkPacket + tabId into a compact 22-byte-header binary payload. */
export function encodeVideoPacket(packet: DecodedVideoPacket): Uint8Array {
  const codecIndex = PREFERRED_VIDEO_CODECS.indexOf(packet.codec);
  if (codecIndex === -1) throw new Error(`Unsupported video codec: ${packet.codec}`);
  const out = new Uint8Array(PACKET_HEADER_BYTES + packet.data.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, PACKET_HEADER_BYTES);
  view.setUint8(0, PACKET_VERSION);
  view.setUint8(1, (packet.key ? 1 : 0) | ((codecIndex & 0x07) << 1));
  view.setUint32(2, packet.tabId >>> 0, true);
  view.setUint16(6, packet.codedWidth, true);
  view.setUint16(8, packet.codedHeight, true);
  view.setUint16(10, packet.width, true);
  view.setUint16(12, packet.height, true);
  view.setFloat64(14, packet.timestamp, true);
  out.set(packet.data, PACKET_HEADER_BYTES);
  return out;
}

/** Decode a binary video packet produced by the capture extension. Returns null on malformed input. */
export function decodeVideoPacket(bytes: Uint8Array): DecodedVideoPacket | null {
  if (bytes.byteLength <= PACKET_HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, PACKET_HEADER_BYTES);
  if (view.getUint8(0) !== PACKET_VERSION) return null;
  const flags = view.getUint8(1);
  const key = (flags & 1) !== 0;
  const codec = PREFERRED_VIDEO_CODECS[(flags >> 1) & 0x07];
  if (!codec) return null;
  const tabId = view.getUint32(2, true);
  const codedWidth = view.getUint16(6, true);
  const codedHeight = view.getUint16(8, true);
  const width = view.getUint16(10, true);
  const height = view.getUint16(12, true);
  const timestamp = view.getFloat64(14, true);
  if (codedWidth <= 0 || codedHeight <= 0 || width <= 0 || height <= 0) return null;
  const data = bytes.subarray(PACKET_HEADER_BYTES);
  return { tabId, codec, key, codedWidth, codedHeight, width, height, timestamp, data };
}

export interface ParsedWsFrame {
  fin: boolean;
  opcode: number;
  payload: Uint8Array;
  bytesConsumed: number;
}

/** Parse one RFC 6455 WebSocket frame from a buffer. Returns null when more bytes are needed. */
export function parseWebSocketFrame(buf: Uint8Array): ParsedWsFrame | null {
  if (buf.byteLength < 2) return null;
  const b0 = buf[0]!;
  const b1 = buf[1]!;
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let length = b1 & 0x7f;
  let offset = 2;

  if (length === 126) {
    if (buf.byteLength < 4) return null;
    length = (buf[2]! << 8) | buf[3]!;
    offset = 4;
  } else if (length === 127) {
    if (buf.byteLength < 10) return null;
    const view = new DataView(buf.buffer, buf.byteOffset + 2, 8);
    const big = view.getBigUint64(0, false);
    if (big > BigInt(64 * 1024 * 1024)) return null;
    length = Number(big);
    offset = 10;
  }

  const maskBytes = masked ? 4 : 0;
  const total = offset + maskBytes + length;
  if (buf.byteLength < total) return null;

  const payload = new Uint8Array(length);
  if (masked) {
    const m0 = buf[offset]!;
    const m1 = buf[offset + 1]!;
    const m2 = buf[offset + 2]!;
    const m3 = buf[offset + 3]!;
    const mask = [m0, m1, m2, m3];
    const start = offset + 4;
    for (let i = 0; i < length; i++) {
      payload[i] = buf[start + i]! ^ mask[i & 3]!;
    }
  } else {
    payload.set(buf.subarray(offset, offset + length));
  }

  return { fin, opcode, payload, bytesConsumed: total };
}

/** Encode an unmasked server-to-client RFC 6455 WebSocket frame. */
export function encodeWebSocketFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const len = payload.byteLength;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen = 4;
  else if (len >= 65536) headerLen = 10;

  const out = new Uint8Array(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    out[1] = len;
  } else if (len < 65536) {
    out[1] = 126;
    out[2] = (len >> 8) & 0xff;
    out[3] = len & 0xff;
  } else {
    out[1] = 127;
    const view = new DataView(out.buffer, out.byteOffset + 2, 8);
    view.setBigUint64(0, BigInt(len), false);
  }
  out.set(payload, headerLen);
  return out;
}

const BG_SCRIPT = `
let activeWsUrl = null;

async function ensureOffscreen() {
  const has = await chrome.offscreen.hasDocument();
  if (!has) {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["USER_MEDIA"],
      justification: "Hardware-accelerated WebCodecs capture for Asterism browser views",
    });
  }
}

globalThis.__asterismListTabIds = async () => {
  const tabs = await chrome.tabs.query({});
  return tabs.map(t => t.id).filter(id => typeof id === "number");
};

globalThis.__asterismConnect = async (wsUrl) => {
  activeWsUrl = wsUrl;
  await ensureOffscreen();
  await chrome.runtime.sendMessage({ type: "connect", wsUrl });
  return true;
};

globalThis.__asterismStartCapture = async (tabId, codedWidth, codedHeight, logicalWidth, logicalHeight, codec) => {
  await ensureOffscreen();
  const streamId = await new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, id => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(id);
    });
  });
  return await chrome.runtime.sendMessage({
    type: "start",
    tabId,
    streamId,
    codedWidth,
    codedHeight,
    logicalWidth,
    logicalHeight,
    codec,
  });
};

globalThis.__asterismStopCapture = async (tabId) => {
  const has = await chrome.offscreen.hasDocument();
  if (!has) return true;
  return await chrome.runtime.sendMessage({ type: "stop", tabId });
};

globalThis.__asterismRequestKeyFrame = async (tabId) => {
  const has = await chrome.offscreen.hasDocument();
  if (!has) return false;
  return await chrome.runtime.sendMessage({ type: "keyframe", tabId });
};
`;

const OFFSCREEN_HTML = `<!doctype html><html><body><script src="offscreen.js"></script></body></html>`;

const OFFSCREEN_SCRIPT = `
const CODECS = ${JSON.stringify(PREFERRED_VIDEO_CODECS)};
const HEADER_BYTES = ${PACKET_HEADER_BYTES};
const PACKET_VERSION = ${PACKET_VERSION};

let ws = null;
const sessions = new Map(); // tabId -> { stop(), requestKeyFrame() }

function sendJson(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }
}

async function probeSupportedCodecs() {
  if (typeof VideoEncoder === "undefined") return [];
  const supported = [];
  for (const codec of CODECS) {
    try {
      const hw = await VideoEncoder.isConfigSupported({
        codec,
        width: 1280,
        height: 720,
        bitrate: 4_000_000,
        framerate: 60,
        latencyMode: "realtime",
        hardwareAcceleration: "prefer-hardware",
        ...(codec.startsWith("avc1") ? { avc: { format: "annexb" } } : {}),
      });
      if (hw.supported) {
        supported.push(codec);
        continue;
      }
      const fallback = await VideoEncoder.isConfigSupported({
        codec,
        width: 1280,
        height: 720,
        bitrate: 4_000_000,
        framerate: 60,
        latencyMode: "realtime",
        hardwareAcceleration: "no-preference",
        ...(codec.startsWith("avc1") ? { avc: { format: "annexb" } } : {}),
      });
      if (fallback.supported) supported.push(codec);
    } catch {}
  }
  return supported;
}

function connectWs(wsUrl) {
  if (ws) {
    try { ws.close(); } catch {}
    ws = null;
  }
  const socket = new WebSocket(wsUrl);
  socket.binaryType = "arraybuffer";
  ws = socket;
  socket.addEventListener("open", async () => {
    const codecs = await probeSupportedCodecs();
    sendJson({ type: "codecs", codecs });
  });
  socket.addEventListener("close", () => {
    if (ws === socket) ws = null;
    for (const s of sessions.values()) s.stop();
    sessions.clear();
  });
}

function stopTab(tabId) {
  const existing = sessions.get(tabId);
  if (existing) {
    sessions.delete(tabId);
    existing.stop();
  }
}

async function startTab(msg) {
  const { tabId, streamId, codedWidth, codedHeight, logicalWidth, logicalHeight, codec } = msg;
  stopTab(tabId);

  const codecIndex = CODECS.indexOf(codec);
  if (codecIndex === -1) return { ok: false, error: "Unsupported codec: " + codec };

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: "tab",
        chromeMediaSourceId: streamId,
        minWidth: codedWidth,
        maxWidth: codedWidth,
        minHeight: codedHeight,
        maxHeight: codedHeight,
        maxFrameRate: 60,
      },
    },
  });

  const track = stream.getVideoTracks()[0];
  if (!track) return { ok: false, error: "No video track captured." };

  let stopped = false;
  let needKeyFrame = true;
  let lastKeyFrameAt = 0;
  let encoder = null;
  let reader = null;

  const bitrate = Math.max(2_000_000, Math.min(10_000_000, Math.round(codedWidth * codedHeight * 4)));
  const isAvc = codec.startsWith("avc1");

  const encodeConfig = async accel => {
    const cfg = {
      codec,
      width: codedWidth,
      height: codedHeight,
      bitrate,
      framerate: 60,
      latencyMode: "realtime",
      hardwareAcceleration: accel,
      ...(isAvc ? { avc: { format: "annexb" } } : {}),
    };
    const res = await VideoEncoder.isConfigSupported(cfg);
    return res.supported ? cfg : null;
  };

  const finalConfig = (await encodeConfig("prefer-hardware")) || (await encodeConfig("no-preference"));
  if (!finalConfig) {
    track.stop();
    return { ok: false, error: "Encoder config unsupported for " + codec };
  }

  encoder = new VideoEncoder({
    output(chunk) {
      if (stopped || !ws || ws.readyState !== WebSocket.OPEN) return;
      const out = new Uint8Array(HEADER_BYTES + chunk.byteLength);
      const view = new DataView(out.buffer);
      view.setUint8(0, PACKET_VERSION);
      view.setUint8(1, (chunk.type === "key" ? 1 : 0) | ((codecIndex & 0x07) << 1));
      view.setUint32(2, tabId >>> 0, true);
      view.setUint16(6, codedWidth, true);
      view.setUint16(8, codedHeight, true);
      view.setUint16(10, logicalWidth, true);
      view.setUint16(12, logicalHeight, true);
      view.setFloat64(14, chunk.timestamp, true);
      chunk.copyTo(out.subarray(HEADER_BYTES));
      try {
        ws.send(out.buffer);
      } catch {}
    },
    error(err) {
      sendJson({ type: "error", tabId, message: String(err?.message || err) });
      stopTab(tabId);
    },
  });

  encoder.configure(finalConfig);

  const processor = new MediaStreamTrackProcessor({ track });
  reader = processor.readable.getReader();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    try { reader?.cancel(); } catch {}
    try { track.stop(); } catch {}
    try { if (encoder && encoder.state !== "closed") encoder.close(); } catch {}
  };

  sessions.set(tabId, {
    stop,
    requestKeyFrame: () => { needKeyFrame = true; },
  });

  (async () => {
    try {
      while (!stopped) {
        const { value: frame, done } = await reader.read();
        if (done || !frame) break;
        if (stopped || !encoder || encoder.state !== "configured") {
          frame.close();
          break;
        }
        // Drop raw frames before encoding if the hardware queue or socket buffer backs up.
        if (encoder.encodeQueueSize > 3 || (ws && ws.bufferedAmount > 2_000_000)) {
          frame.close();
          continue;
        }
        const now = performance.now();
        const keyFrame = needKeyFrame || now - lastKeyFrameAt > 3000;
        if (keyFrame) {
          needKeyFrame = false;
          lastKeyFrameAt = now;
        }
        try {
          encoder.encode(frame, { keyFrame });
        } finally {
          frame.close();
        }
      }
    } catch (err) {
      if (!stopped) sendJson({ type: "error", tabId, message: String(err?.message || err) });
    } finally {
      if (sessions.get(tabId)?.stop === stop) sessions.delete(tabId);
      stop();
    }
  })();

  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "connect") {
    connectWs(msg.wsUrl);
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === "stop") {
    stopTab(msg.tabId);
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === "keyframe") {
    const s = sessions.get(msg.tabId);
    if (s) s.requestKeyFrame();
    sendResponse({ ok: !!s });
    return false;
  }
  if (msg.type === "start") {
    startTab(msg)
      .then(res => sendResponse(res))
      .catch(err => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }
  return false;
});
`;

export interface CaptureExtensionFiles {
  extDir: string;
  extensionId: string;
}

/** Ensure the deterministic MV3 capture extension exists inside the plugin cache directory. */
export async function ensureCaptureExtension(cacheDir: string): Promise<CaptureExtensionFiles> {
  const extDir = join(cacheDir, "capture-ext");
  await mkdir(extDir, { recursive: true });

  const manifestPath = join(extDir, "manifest.json");
  let keyBase64: string | null = null;
  try {
    const existing = JSON.parse(await readFile(manifestPath, "utf8")) as { key?: unknown };
    if (typeof existing.key === "string" && existing.key.length > 64) {
      keyBase64 = existing.key;
    }
  } catch {
    /* Generate fresh deterministic key once. */
  }

  let spkiDer: Buffer;
  if (keyBase64) {
    spkiDer = Buffer.from(keyBase64, "base64");
  } else {
    const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    spkiDer = publicKey.export({ type: "spki", format: "der" });
    keyBase64 = spkiDer.toString("base64");
  }

  const extensionId = deriveExtensionId(spkiDer);
  const manifest = {
    manifest_version: 3,
    name: "Asterism Capture Bridge",
    version: "1.0.0",
    key: keyBase64,
    permissions: ["tabCapture", "offscreen", "tabs"],
    host_permissions: ["<all_urls>"],
    background: { service_worker: "bg.js" },
  };

  await Promise.all([
    writeFile(manifestPath, JSON.stringify(manifest, null, 2)),
    writeFile(join(extDir, "bg.js"), BG_SCRIPT),
    writeFile(join(extDir, "offscreen.html"), OFFSCREEN_HTML),
    writeFile(join(extDir, "offscreen.js"), OFFSCREEN_SCRIPT),
  ]);

  return { extDir, extensionId };
}

interface CaptureSwGlobals {
  __asterismConnect(wsUrl: string): Promise<boolean>;
  __asterismListTabIds(): Promise<number[]>;
  __asterismStartCapture(
    tabId: number,
    codedWidth: number,
    codedHeight: number,
    logicalWidth: number,
    logicalHeight: number,
    codec: string,
  ): Promise<{ ok?: boolean; error?: string }>;
  __asterismStopCapture(tabId: number): Promise<void>;
  __asterismRequestKeyFrame(tabId: number): Promise<boolean>;
}

/**
 * Localhost-only binary WebSocket bridge between the capture extension inside Chromium
 * and the Asterism plugin runtime. Streams hardware-encoded WebCodecs video chunks with
 * zero base64 overhead.
 */
export class VideoStreamBridge {
  private server: Server | null = null;
  private socket: Duplex | null = null;
  private sw: Worker | null = null;
  private token = "";
  private wsUrl = "";
  private _supportedCodecs: readonly VideoCodecId[] = [];
  private codecsReadyResolve: (() => void) | null = null;
  private readonly listeners = new Map<number, (packet: VideoChunkPacket) => void>();
  private readonly errorListeners = new Map<number, (message: string) => void>();
  private closed = false;

  private readonly logError: (message: string, error?: unknown) => void;

  constructor(logError: (message: string, error?: unknown) => void) {
    this.logError = logError;
  }

  get available(): boolean {
    return !this.closed && this.sw !== null && this.socket !== null && this._supportedCodecs.length > 0;
  }

  get supportedCodecs(): readonly VideoCodecId[] {
    return this._supportedCodecs;
  }

  async startServer(): Promise<void> {
    if (this.server) return;
    this.token = randomBytes(24).toString("hex");
    const server = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    server.on("upgrade", (req, socket) => this.handleUpgrade(req, socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("Could not bind loopback video bridge port.");
    }
    this.server = server;
    this.wsUrl = `ws://127.0.0.1:${addr.port}/?token=${this.token}`;
  }

  /**
   * Attach to the capture extension ServiceWorker inside the launched Chromium context.
   * Returns true if hardware/WebCodecs streaming is ready; false if the browser does not
   * support extensions (e.g. branded Chrome fallback), allowing seamless Screencast fallback.
   */
  async attachContext(context: BrowserContext, extensionId: string): Promise<boolean> {
    if (!this.server || !this.wsUrl) return false;
    const expectedPrefix = `chrome-extension://${extensionId}/`;
    let sw = context.serviceWorkers().find(w => w.url().startsWith(expectedPrefix)) ?? null;
    if (!sw) {
      sw = await new Promise<Worker | null>(resolve => {
        const timer = setTimeout(() => {
          context.off("serviceworker", onWorker);
          resolve(null);
        }, 2000);
        const onWorker = (worker: Worker) => {
          if (worker.url().startsWith(expectedPrefix)) {
            clearTimeout(timer);
            context.off("serviceworker", onWorker);
            resolve(worker);
          }
        };
        context.on("serviceworker", onWorker);
      });
    }
    if (!sw || this.closed) return false;
    this.sw = sw;

    const codecsReady = new Promise<void>(resolve => {
      this.codecsReadyResolve = resolve;
      setTimeout(resolve, 2500);
    });

    try {
      await sw.evaluate((url: string) => (globalThis as unknown as CaptureSwGlobals).__asterismConnect(url), this.wsUrl);
      await codecsReady;
    } catch (error) {
      this.logError("Capture extension connect failed; falling back to screencast.", error);
      this.sw = null;
      return false;
    }
    return this.available;
  }

  async listTabIds(): Promise<number[]> {
    if (!this.sw) return [];
    try {
      return await this.sw.evaluate(() => (globalThis as unknown as CaptureSwGlobals).__asterismListTabIds());
    } catch {
      return [];
    }
  }

  subscribeTab(tabId: number, onPacket: (packet: VideoChunkPacket) => void, onError?: (message: string) => void): () => void {
    this.listeners.set(tabId, onPacket);
    if (onError) this.errorListeners.set(tabId, onError);
    return () => {
      if (this.listeners.get(tabId) === onPacket) this.listeners.delete(tabId);
      if (onError && this.errorListeners.get(tabId) === onError) this.errorListeners.delete(tabId);
    };
  }

  async startCapture(
    tabId: number,
    codedWidth: number,
    codedHeight: number,
    logicalWidth: number,
    logicalHeight: number,
    codec: VideoCodecId,
  ): Promise<boolean> {
    if (!this.sw || !this.available) return false;
    try {
      const res = await this.sw.evaluate(
        (args: [number, number, number, number, number, string]) =>
          (globalThis as unknown as CaptureSwGlobals).__asterismStartCapture(...args),
        [tabId, codedWidth, codedHeight, logicalWidth, logicalHeight, codec] as [number, number, number, number, number, string],
      );
      if (!res?.ok) {
        if (res?.error) this.logError(`Video capture failed for tab ${tabId}: ${res.error}`);
        return false;
      }
      return true;
    } catch (error) {
      this.logError(`Video capture start error for tab ${tabId}.`, error);
      return false;
    }
  }

  async stopCapture(tabId: number): Promise<void> {
    if (!this.sw) return;
    try {
      await this.sw.evaluate(
        (id: number) => (globalThis as unknown as CaptureSwGlobals).__asterismStopCapture(id),
        tabId,
      );
    } catch {
      /* Extension context closed. */
    }
  }

  async requestKeyFrame(tabId: number): Promise<void> {
    if (!this.sw) return;
    try {
      await this.sw.evaluate(
        (id: number) => (globalThis as unknown as CaptureSwGlobals).__asterismRequestKeyFrame(id),
        tabId,
      );
    } catch {
      /* Extension context closed. */
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.sw = null;
    this._supportedCodecs = [];
    this.listeners.clear();
    this.errorListeners.clear();
    if (this.socket) {
      try { this.socket.destroy(); } catch {}
      this.socket = null;
    }
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex): void {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const provided = url.searchParams.get("token") ?? "";
    const key = req.headers["sec-websocket-key"];
    const tokenOk =
      provided.length === this.token.length &&
      timingSafeEqual(Buffer.from(provided), Buffer.from(this.token));

    if (!tokenOk || typeof key !== "string" || !key) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = createHash("sha1").update(key + WS_MAGIC_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    if (this.socket && this.socket !== socket) {
      try { this.socket.destroy(); } catch {}
    }
    this.socket = socket;

    let buffer: Buffer = Buffer.alloc(0);
    let fragOpcode = 0;
    let fragChunks: Uint8Array[] = [];

    const handleMessage = (opcode: number, payload: Uint8Array) => {
      if (opcode === 0x2) {
        const packet = decodeVideoPacket(payload);
        if (!packet) return;
        const listener = this.listeners.get(packet.tabId);
        if (listener) {
          listener({
            codec: packet.codec,
            key: packet.key,
            data: packet.data,
            codedWidth: packet.codedWidth,
            codedHeight: packet.codedHeight,
            width: packet.width,
            height: packet.height,
            timestamp: packet.timestamp,
          });
        }
        return;
      }
      if (opcode === 0x1) {
        try {
          const msg = JSON.parse(Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString("utf8")) as {
            type?: string;
            codecs?: unknown;
            tabId?: unknown;
            message?: unknown;
          };
          if (msg.type === "codecs" && Array.isArray(msg.codecs)) {
            this._supportedCodecs = msg.codecs.filter((c): c is VideoCodecId =>
              typeof c === "string" && (PREFERRED_VIDEO_CODECS as readonly string[]).includes(c),
            );
            this.codecsReadyResolve?.();
            this.codecsReadyResolve = null;
          } else if (msg.type === "error" && typeof msg.tabId === "number") {
            const onErr = this.errorListeners.get(msg.tabId);
            if (onErr) onErr(typeof msg.message === "string" ? msg.message : "Video encoder error.");
          }
        } catch {
          /* Ignore malformed control JSON. */
        }
      }
    };

    socket.on("data", (chunk: Buffer) => {
      buffer = buffer.byteLength === 0 ? chunk : Buffer.concat([buffer, chunk]);
      while (buffer.byteLength >= 2) {
        const parsed = parseWebSocketFrame(buffer);
        if (!parsed) break;
        buffer = buffer.subarray(parsed.bytesConsumed);

        if (parsed.opcode === 0x8) {
          socket.end(encodeWebSocketFrame(0x8, new Uint8Array(0)));
          return;
        }
        if (parsed.opcode === 0x9) {
          socket.write(encodeWebSocketFrame(0xa, parsed.payload));
          continue;
        }
        if (parsed.opcode === 0xa) continue;

        if (parsed.opcode === 0x0) {
          fragChunks.push(parsed.payload);
          if (parsed.fin) {
            const combined = Buffer.concat(fragChunks);
            const op = fragOpcode;
            fragOpcode = 0;
            fragChunks = [];
            handleMessage(op, new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength));
          }
        } else if (!parsed.fin) {
          fragOpcode = parsed.opcode;
          fragChunks = [parsed.payload];
        } else {
          handleMessage(parsed.opcode, parsed.payload);
        }
      }
    });

    socket.on("close", () => {
      if (this.socket === socket) this.socket = null;
    });
    socket.on("error", () => {
      if (this.socket === socket) this.socket = null;
    });
  }
}
