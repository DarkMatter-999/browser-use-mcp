import type { JsonObject } from "@browser-use/protocol";

export interface CdpEvent {
  method: string;
  params?: object;
}

/** The slice of a CDP session the tab model needs. Playwright's `CDPSession` and `TargetSession` both fit. */
export interface CdpSessionLike {
  send(method: string, params: JsonObject): Promise<unknown>;
  on(event: "event", listener: (event: CdpEvent) => void): unknown;
  off(event: "event", listener: (event: CdpEvent) => void): unknown;
  detach(): Promise<void>;
}
