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

export interface BrowserFrame {
  data: Uint8Array;
  width: number;
  height: number;
  sessionId: number;
}

export type FrameListener = (frame: BrowserFrame) => void;

class BrowserLink {
  status: BrowserStatus;
  consoleEntries: ConsoleEntry[] = [];
  networkEntries: NetworkEntry[] = [];
  end: ChannelEnd | null = null;
  lastFrame: BrowserFrame | null = null;

  private readonly listeners = new Set<() => void>();
  private readonly frameListeners = new Set<FrameListener>();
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
      }
      this.notify();
      return;
    }
    if (message.type === "logs") {
      this.consoleEntries = message.console;
      this.networkEntries = message.network;
      this.notify();
      return;
    }
    const frame: BrowserFrame = {
      data: message.data,
      width: message.width,
      height: message.height,
      sessionId: message.sessionId,
    };
    this.lastFrame = frame;
    if (this.frameListeners.size === 0) {
      this.send({ type: "ack", sessionId: frame.sessionId });
      return;
    }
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
  const end = useSyncExternalStore(current.subscribe, () => current.end);
  return { link: current, status, consoleEntries, networkEntries, end };
}
