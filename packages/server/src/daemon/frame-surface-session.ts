import { BrowserUseError, type JsonObject } from "@browser-use/protocol";
import type { CdpEvent, CdpSessionLike } from "./cdp-session";

interface Clip {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberAt(value: unknown, key: string): number | undefined {
  if (!isRecord(value)) return undefined;
  const field = value[key];
  return typeof field === "number" && Number.isFinite(field) ? field : undefined;
}

/**
 * A DevTools panel is an `iframe` target: its own session can inspect and drive it, but
 * `Page.captureScreenshot` is only allowed on top-level targets. This session sends everything to the
 * frame's own session and answers screenshots through the parent DevTools session, clipped to the
 * frame's box.
 */
export class FrameSurfaceSession implements CdpSessionLike {
  readonly #child: CdpSessionLike;
  readonly #parent: CdpSessionLike;
  readonly #frameId: string;

  constructor(child: CdpSessionLike, parent: CdpSessionLike, frameId: string) {
    this.#child = child;
    this.#parent = parent;
    this.#frameId = frameId;
  }

  send(method: string, params: JsonObject): Promise<unknown> {
    if (method === "Page.captureScreenshot") return this.#screenshot(params);
    return this.#child.send(method, params);
  }

  on(event: "event", listener: (event: CdpEvent) => void): unknown {
    return this.#child.on(event, listener);
  }

  off(event: "event", listener: (event: CdpEvent) => void): unknown {
    return this.#child.off(event, listener);
  }

  detach(): Promise<void> {
    return this.#child.detach();
  }

  async #screenshot(params: JsonObject): Promise<unknown> {
    const owner = await this.#parent.send("DOM.getFrameOwner", { frameId: this.#frameId });
    const backendNodeId = numberAt(owner, "backendNodeId");
    if (backendNodeId === undefined) {
      throw new BrowserUseError("INTERNAL", "Could not find the element that hosts this panel");
    }
    const box = await this.#parent.send("DOM.getBoxModel", { backendNodeId });
    const bounds = this.#bounds(box);
    const requested = isRecord(params.clip) ? params.clip : undefined;
    const clip: Clip = requested
      ? {
          x: bounds.x + (numberAt(requested, "x") ?? 0),
          y: bounds.y + (numberAt(requested, "y") ?? 0),
          width: numberAt(requested, "width") ?? bounds.width,
          height: numberAt(requested, "height") ?? bounds.height,
          scale: numberAt(requested, "scale") ?? 1,
        }
      : { ...bounds, scale: 1 };
    return this.#parent.send("Page.captureScreenshot", { ...params, clip: { ...clip } });
  }

  #bounds(box: unknown): Omit<Clip, "scale"> {
    const model = isRecord(box) ? box.model : undefined;
    const content = isRecord(model) ? model.content : undefined;
    const invalid = new BrowserUseError("INTERNAL", "The panel has no usable box to capture");
    if (!Array.isArray(content) || content.length < 8) throw invalid;
    const xs: number[] = [];
    const ys: number[] = [];
    for (let index = 0; index < 8; index += 2) {
      const x: unknown = content[index];
      const y: unknown = content[index + 1];
      if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x + y)) throw invalid;
      xs.push(x);
      ys.push(y);
    }
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    const width = Math.max(...xs) - x;
    const height = Math.max(...ys) - y;
    if (width <= 0 || height <= 0) throw invalid;
    return { x, y, width, height };
  }
}
