import { afterEach, expect, it, vi } from "vitest";
import { follow } from "../src/console-live.js";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("cancels its reconnect timer when stopped, so a stopped follower never connects again", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => { throw new Error("offline"); });
  vi.stubGlobal("fetch", fetch);
  const stop = follow("/api/agents/shop/stream", "d".repeat(64), () => {}, () => {});
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(1);
  stop();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(fetch).toHaveBeenCalledTimes(1);
});
