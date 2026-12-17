import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOSE_GRACE_MS, LaunchedBrowserReaper } from "../src/daemon/launched-reaper";

describe("LaunchedBrowserReaper", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function make(onError?: (error: unknown) => void) {
    const close = vi.fn(() => Promise.resolve());
    const reaper = new LaunchedBrowserReaper({ close, ...(onError ? { onError } : {}) });
    return { close, reaper };
  }

  it("uses a five minute grace period", () => {
    expect(CLOSE_GRACE_MS).toBe(5 * 60_000);
  });

  it("closes after 5 minutes with no clients", async () => {
    const { close, reaper } = make();
    reaper.clientsChanged(0);
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not close one second before the grace period ends", async () => {
    const { close, reaper } = make();
    reaper.clientsChanged(0);
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS - 1000);
    expect(close).not.toHaveBeenCalled();
  });

  it("a client reconnecting inside the grace period cancels the close", async () => {
    const { close, reaper } = make();
    reaper.clientsChanged(0);
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS - 1000);
    reaper.clientsChanged(1);
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS * 2);
    expect(close).not.toHaveBeenCalled();
  });

  it("repeated zero counts do not restart the timer", async () => {
    const { close, reaper } = make();
    reaper.clientsChanged(0);
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS - 1000);
    reaper.clientsChanged(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("dispose cancels a pending close", async () => {
    const { close, reaper } = make();
    reaper.clientsChanged(0);
    reaper.dispose();
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS * 2);
    expect(close).not.toHaveBeenCalled();
  });

  it("sends close errors to onError", async () => {
    const onError = vi.fn();
    const failure = new Error("boom");
    const reaper = new LaunchedBrowserReaper({
      close: () => Promise.reject(failure),
      onError,
    });
    reaper.clientsChanged(0);
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
    expect(onError).toHaveBeenCalledWith(failure);
  });
});
