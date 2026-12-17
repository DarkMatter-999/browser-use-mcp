/** How long the daemon waits after the last MCP client leaves before closing launched browsers. */
export const CLOSE_GRACE_MS = 5 * 60_000;

export interface LaunchedBrowserReaperOptions {
  graceMs?: number;
  /** Closes the browsers that were started at runtime. */
  close(): Promise<void>;
  onError?(error: unknown): void;
}

/** Closes runtime-launched browsers once no client has been connected for the grace period. */
export class LaunchedBrowserReaper {
  readonly #options: LaunchedBrowserReaperOptions;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: LaunchedBrowserReaperOptions) {
    this.#options = options;
  }

  clientsChanged(count: number): void {
    if (count > 0) {
      this.dispose();
      return;
    }
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#options.close().catch((error: unknown) => {
        this.#options.onError?.(error);
      });
    }, this.#options.graceMs ?? CLOSE_GRACE_MS);
    this.#timer.unref();
  }

  dispose(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}
