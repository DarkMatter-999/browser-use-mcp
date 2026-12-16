import { describe, expect, it } from "vitest";
import type { JsonObject } from "@browser-use/protocol";
import type { CdpEvent, CdpSessionLike } from "../src/daemon/cdp-session";
import { FrameSurfaceSession } from "../src/daemon/frame-surface-session";

class FakeCdp implements CdpSessionLike {
  readonly calls: { method: string; params: JsonObject }[] = [];
  readonly listeners = new Set<(event: CdpEvent) => void>();
  detached = 0;
  responses: Record<string, unknown> = {};
  failures: Record<string, string> = {};

  send(method: string, params: JsonObject): Promise<unknown> {
    this.calls.push({ method, params });
    const failure = this.failures[method];
    if (failure !== undefined) return Promise.reject(new Error(failure));
    return Promise.resolve(this.responses[method] ?? {});
  }
  on(_event: "event", listener: (event: CdpEvent) => void): this {
    this.listeners.add(listener);
    return this;
  }
  off(_event: "event", listener: (event: CdpEvent) => void): this {
    this.listeners.delete(listener);
    return this;
  }
  detach(): Promise<void> {
    this.detached += 1;
    return Promise.resolve();
  }
}

function setup() {
  const child = new FakeCdp();
  const parent = new FakeCdp();
  parent.responses["DOM.getFrameOwner"] = { backendNodeId: 77 };
  parent.responses["DOM.getBoxModel"] = {
    model: { content: [10, 20, 110, 20, 110, 70, 10, 70] },
  };
  parent.responses["Page.captureScreenshot"] = { data: "PARENT-PNG" };
  child.responses["Page.captureScreenshot"] = { data: "CHILD-PNG" };
  child.responses["Runtime.evaluate"] = { result: { value: 2 } };
  return { child, parent, session: new FrameSurfaceSession(child, parent, "FRAME-1") };
}

describe("FrameSurfaceSession", () => {
  it("sends ordinary commands to the child", async () => {
    const { child, parent, session } = setup();
    await expect(session.send("Runtime.evaluate", { expression: "1+1" })).resolves.toEqual({
      result: { value: 2 },
    });
    expect(child.calls).toEqual([{ method: "Runtime.evaluate", params: { expression: "1+1" } }]);
    expect(parent.calls).toEqual([]);
  });

  it("captures screenshots through the parent, clipped to the frame owner's box", async () => {
    const { child, parent, session } = setup();
    await expect(session.send("Page.captureScreenshot", { format: "png" })).resolves.toEqual({
      data: "PARENT-PNG",
    });
    expect(child.calls).toEqual([]);
    expect(parent.calls.map((call) => call.method)).toEqual([
      "DOM.getFrameOwner",
      "DOM.getBoxModel",
      "Page.captureScreenshot",
    ]);
    expect(parent.calls[0]?.params).toEqual({ frameId: "FRAME-1" });
    expect(parent.calls[1]?.params).toEqual({ backendNodeId: 77 });
    expect(parent.calls[2]?.params).toEqual({
      format: "png",
      clip: { x: 10, y: 20, width: 100, height: 50, scale: 1 },
    });
  });

  it("offsets a caller-supplied clip by the frame owner's origin and keeps its size and scale", async () => {
    const { parent, session } = setup();
    await session.send("Page.captureScreenshot", {
      clip: { x: 5, y: 6, width: 30, height: 40, scale: 2 },
    });
    expect(parent.calls[2]?.params).toEqual({
      clip: { x: 15, y: 26, width: 30, height: 40, scale: 2 },
    });
  });

  it("accepts a box model whose quad is not axis-aligned by using its bounding box", async () => {
    const { parent, session } = setup();
    parent.responses["DOM.getBoxModel"] = { model: { content: [12, 10, 52, 14, 50, 44, 8, 40] } };
    await session.send("Page.captureScreenshot", {});
    expect(parent.calls[2]?.params).toMatchObject({
      clip: { x: 8, y: 10, width: 44, height: 34, scale: 1 },
    });
  });

  it("fails with a clear error when the frame owner or box cannot be resolved", async () => {
    const missingOwner = setup();
    missingOwner.parent.failures["DOM.getFrameOwner"] = "No frame";
    await expect(missingOwner.session.send("Page.captureScreenshot", {})).rejects.toThrow();
    expect(missingOwner.parent.calls.map((call) => call.method)).not.toContain(
      "Page.captureScreenshot",
    );

    const badBox = setup();
    badBox.parent.responses["DOM.getBoxModel"] = { model: { content: [1, 2, 3] } };
    await expect(badBox.session.send("Page.captureScreenshot", {})).rejects.toThrow(/box/i);

    const emptyBox = setup();
    emptyBox.parent.responses["DOM.getBoxModel"] = { model: { content: [5, 5, 5, 5, 5, 5, 5, 5] } };
    await expect(emptyBox.session.send("Page.captureScreenshot", {})).rejects.toThrow(/box/i);
  });

  it("forwards child events and honours off()", () => {
    const { child, session } = setup();
    const seen: string[] = [];
    const listener = (event: CdpEvent): void => {
      seen.push(event.method);
    };
    session.on("event", listener);
    for (const handler of child.listeners) handler({ method: "Page.loadEventFired" });
    session.off("event", listener);
    for (const handler of child.listeners) handler({ method: "Page.frameNavigated" });
    expect(seen).toEqual(["Page.loadEventFired"]);
  });

  it("detach detaches only the child", async () => {
    const { child, parent, session } = setup();
    await session.detach();
    expect(child.detached).toBe(1);
    expect(parent.detached).toBe(0);
  });
});
