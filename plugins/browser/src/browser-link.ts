import { useEffect, useSyncExternalStore } from "react";
import type { ChannelEnd, ResourceRef } from "@asterism-app/sdk/contracts";
import type { RendererChannel, RendererObjectContext } from "@asterism-app/sdk/renderer";
import {
  BrowserChannel,
  inactiveBrowserStatus,
  type BrowserDown,
  type BrowserResourceState,
  type BrowserStatus,
  type BrowserUp,
  type ConsoleEntry,
  type NetworkEntry,
} from "./contract.ts";
import type { ImeAnchor } from "./driver.ts";

export interface BrowserFrame {
  data: Uint8Array;
  width: number;
  height: number;
  sessionId: number;
}

export interface BrowserVideoChunk {
  codec: string;
  key: boolean;
  data: Uint8Array;
  codedWidth: number;
  codedHeight: number;
  width: number;
  height: number;
  timestamp: number;
}

export type FrameListener = (frame: BrowserFrame) => void;
export type VideoListener = (chunk: BrowserVideoChunk) => void;

const DEFAULT_IME: ImeAnchor = { active: false, x: 0, y: 0, width: 0, height: 0 };
const MAX_LOCAL_GOP = 90;

class BrowserLink {
  status: BrowserStatus;
  consoleEntries: ConsoleEntry[] = [];
  networkEntries: NetworkEntry[] = [];
  cursor = "default";
  ime: ImeAnchor = DEFAULT_IME;
  surfaceId: string | null = null;
  end: ChannelEnd | null = null;
  lastFrame: BrowserFrame | null = null;
  gopChunks: BrowserVideoChunk[] = [];

  private readonly listeners = new Set<() => void>();
  private readonly frameListeners = new Set<FrameListener>();
  private readonly videoListeners = new Set<VideoListener>();
  private users = 0;
  private readonly channel: RendererChannel<BrowserUp, BrowserDown>;

  constructor(
    initial: BrowserResourceState,
    open: RendererObjectContext["openChannel"],
    private readonly released: () => void,
  ) {
    this.status = inactiveBrowserStatus(initial, true);
    this.channel = open(BrowserChannel);
    this.channel.onMessage(frame => this.receive(frame));
    void this.channel.closed.then(end => {
      this.released();
      if (end.reason !== "closed") {
        this.end = end;
        this.notify();
      }
    });
  }

  private receive(message: BrowserDown): void {
    if (message.type === "status") {
      this.status = message.status;
      if (message.status.state === "inactive") {
        this.lastFrame = null;
        this.gopChunks = [];
        this.cursor = "default";
        this.ime = DEFAULT_IME;
        this.surfaceId = null;
      }
      this.notify();
      return;
    }
    if (message.type === "surface") {
      if (this.surfaceId !== message.surfaceId) {
        this.surfaceId = message.surfaceId;
        this.notify();
      }
      return;
    }
    if (message.type === "logs") {
      this.consoleEntries = message.console;
      this.networkEntries = message.network;
      this.notify();
      return;
    }
    if (message.type === "cursor") {
      if (this.cursor !== message.cursor) {
        this.cursor = message.cursor;
        this.notify();
      }
      return;
    }
    if (message.type === "ime") {
      this.ime = { active: message.active, x: message.x, y: message.y, width: message.width, height: message.height };
      this.notify();
      return;
    }
    if (message.type === "clipboard") {
      if (message.text && typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(message.text).catch(() => {});
      }
      return;
    }
    if (message.type === "video") {
      const chunk: BrowserVideoChunk = {
        codec: message.codec,
        key: message.key,
        data: message.data,
        codedWidth: message.codedWidth,
        codedHeight: message.codedHeight,
        width: message.width,
        height: message.height,
        timestamp: message.timestamp,
      };
      if (chunk.key) {
        this.gopChunks = [chunk];
      } else if (this.gopChunks.length > 0 && this.gopChunks.length < MAX_LOCAL_GOP) {
        this.gopChunks.push(chunk);
      }
      for (const listener of this.videoListeners) {
        listener(chunk);
      }
      return;
    }
    const frame: BrowserFrame = {
      data: message.data,
      width: message.width,
      height: message.height,
      sessionId: message.sessionId,
    };
    this.lastFrame = frame;
    for (const listener of this.frameListeners) {
      listener(frame);
    }
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  send(message: BrowserUp): void {
    try {
      this.channel.send(message);
    } catch {
      /* Channel ended. */
    }
  }

  attachFrame(listener: FrameListener): () => void {
    this.frameListeners.add(listener);
    if (this.lastFrame) listener(this.lastFrame);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  attachVideo(listener: VideoListener): () => void {
    this.videoListeners.add(listener);
    if (this.gopChunks.length > 0) {
      for (const chunk of this.gopChunks) listener(chunk);
    }
    return () => {
      this.videoListeners.delete(listener);
    };
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  acquire(): void {
    this.users++;
  }

  release(): void {
    if (--this.users > 0) return;
    queueMicrotask(() => {
      if (this.users === 0) {
        this.channel.close();
        this.released();
      }
    });
  }
}

const links = new Map<string, BrowserLink>();
const keyOf = (ref: ResourceRef) => `${ref.sessionId}\n${ref.id}`;

function getLink(object: RendererObjectContext, initial: BrowserResourceState): BrowserLink {
  const id = keyOf(object.ref);
  let current = links.get(id);
  if (!current) {
    const created: BrowserLink = new BrowserLink(initial, object.openChannel, () => {
      if (links.get(id) === created) links.delete(id);
    });
    links.set(id, current = created);
  }
  return current;
}

export function useBrowserLink(object: RendererObjectContext, initial: BrowserResourceState) {
  const current = getLink(object, initial);
  useEffect(() => {
    current.acquire();
    return () => current.release();
  }, [current]);
  const status = useSyncExternalStore(current.subscribe, () => current.status);
  const consoleEntries = useSyncExternalStore(current.subscribe, () => current.consoleEntries);
  const networkEntries = useSyncExternalStore(current.subscribe, () => current.networkEntries);
  const cursor = useSyncExternalStore(current.subscribe, () => current.cursor);
  const ime = useSyncExternalStore(current.subscribe, () => current.ime);
  const surfaceId = useSyncExternalStore(current.subscribe, () => current.surfaceId);
  const end = useSyncExternalStore(current.subscribe, () => current.end);
  return { link: current, status, consoleEntries, networkEntries, cursor, ime, surfaceId, end };
}
