import type { Viewport } from "./contract.ts";

/**
 * Hardware-accelerated video codecs negotiated between the page driver and renderers.
 * Ordered by preference: H.264 High/Baseline (VideoToolbox/NVENC/VAAPI) -> VP9 -> VP8.
 */
export const PREFERRED_VIDEO_CODECS = [
  "avc1.640033",
  "avc1.42002a",
  "vp09.00.41.08",
  "vp8",
] as const;

export type VideoCodecId = (typeof PREFERRED_VIDEO_CODECS)[number];

export interface VideoChunkPacket {
  codec: VideoCodecId;
  key: boolean;
  data: Uint8Array;
  codedWidth: number;
  codedHeight: number;
  width: number;
  height: number;
  timestamp: number;
}

export interface JpegFramePacket {
  data: Uint8Array;
  width: number;
  height: number;
  sessionId: number;
}

export interface ImeAnchor {
  active: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MouseInputPayload {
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

export interface KeyInputPayload {
  action: "down" | "up" | "insert";
  key?: string;
  code?: string;
  text?: string;
  keyCode?: number;
  modifiers?: number;
  commands?: readonly string[];
}

export type TransportMode = "video" | "screencast" | "idle";

/**
 * Backend-agnostic page transport & input surface interface.
 * Today backed by Playwright + hardware WebCodecs / pipelined CDP Screencast;
 * designed so a future Host OSR (SharedTexture) driver can implement the same boundary
 * without rewriting BrowserPageSession, agent tools, or UI cards.
 */
export interface PageSurfaceCallbacks {
  onVideoChunk(packet: VideoChunkPacket): void;
  onJpegFrame(packet: JpegFramePacket): void;
  onCursorChanged(cursor: string): void;
  onImeChanged(anchor: ImeAnchor): void;
}

export interface PageTransportConfig {
  viewport: Viewport;
  dpr: number;
  acceptedCodecs: readonly string[];
  active: boolean;
}
