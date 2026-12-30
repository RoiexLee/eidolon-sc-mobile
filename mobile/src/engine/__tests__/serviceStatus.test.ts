import { describe, expect, it } from "vitest";
import {
  DEFAULT_WINDOW_MINUTES,
  ServiceStatusTracker,
  STATUS_SERVICES,
  type StatusService,
} from "../serviceStatus";

describe("ServiceStatusTracker", () => {
  it("reports idle when no calls exist in window and strictly preserves upstream service order", () => {
    const tracker = new ServiceStatusTracker();
    expect(tracker.windowMinutes).toBe(DEFAULT_WINDOW_MINUTES);

    const now = new Date("2026-12-30T10:00:00.000Z");
    // Pass configured services in reverse / shuffled order.
    const snap = tracker.snapshot(
      ["image", "rerank", "chat_llm", "judge", "tts", "embedding", "stt", "memory_llm"],
      now,
    );

    expect(snap.window_minutes).toBe(30);
    expect(snap.services.map((s) => s.service)).toEqual(STATUS_SERVICES);
    expect(snap.services.every((s) => s.status === "idle")).toBe(true);

    // Subsets and Set inputs only emit configured services in canonical order.
    const subset = tracker.snapshot(new Set<StatusService>(["rerank", "chat_llm", "judge"]), now);
    expect(subset.services).toEqual([
      { service: "chat_llm", status: "idle" },
      { service: "judge", status: "idle" },
      { service: "rerank", status: "idle" },
    ]);

    expect(tracker.snapshot([], now)).toEqual({ window_minutes: 30, services: [] });
  });

  it("classifies ok, unsteady (>= 0.05), and down (>= 0.5) at exact thresholds", () => {
    const tracker = new ServiceStatusTracker();
    const base = new Date("2026-12-30T10:00:00.000Z");

    // 1 / 21 failures = 0.0476... < 0.05 -> ok
    for (let i = 0; i < 20; i += 1) {
      tracker.record("chat_llm", true, base);
    }
    tracker.record("chat_llm", false, base);

    // 1 / 20 failures = 0.05 -> unsteady (exact boundary)
    for (let i = 0; i < 19; i += 1) {
      tracker.record("tts", true, base);
    }
    tracker.record("tts", false, base);

    // 49 / 100 failures = 0.49 < 0.5 -> still unsteady
    for (let i = 0; i < 51; i += 1) {
      tracker.record("stt", true, base);
    }
    for (let i = 0; i < 49; i += 1) {
      tracker.record("stt", false, base);
    }

    // 1 / 2 failures = 0.5 -> down (exact boundary)
    tracker.record("judge", true, base);
    tracker.record("judge", false, base);

    // 100% failure -> down
    tracker.record("embedding", false, base);

    const snap = tracker.snapshot(
      ["embedding", "judge", "stt", "tts", "chat_llm", "image"],
      base,
    );
    expect(snap.services).toEqual([
      { service: "chat_llm", status: "ok" },
      { service: "tts", status: "unsteady" },
      { service: "stt", status: "unsteady" },
      { service: "judge", status: "down" },
      { service: "embedding", status: "down" },
      { service: "image", status: "idle" },
    ]);
  });

  it("evicts samples outside the 30-minute sliding window", () => {
    const tracker = new ServiceStatusTracker(30);
    const t0 = new Date("2026-12-30T10:00:00.000Z");
    const t10 = new Date("2026-12-30T10:10:00.000Z");

    // Failing call at t0, succeeding call at t0 + 10m -> initially 1/2 = 0.5 (down)
    tracker.record("chat_llm", false, t0);
    tracker.record("chat_llm", true, t10);
    expect(tracker.snapshot(["chat_llm"], t10).services[0].status).toBe("down");

    // 1ms before t0 expires: still within window -> down
    const tBeforeExpiry = new Date(t0.getTime() + 30 * 60_000 - 1);
    expect(tracker.snapshot(["chat_llm"], tBeforeExpiry).services[0].status).toBe("down");

    // At exact 30m boundary (`at <= now - window`), t0 is evicted -> only t10 (ok) remains
    const tAtExpiry = new Date(t0.getTime() + 30 * 60_000);
    expect(tracker.snapshot(["chat_llm"], tAtExpiry).services[0].status).toBe("ok");

    // After t10 also expires -> back to idle
    const tAllExpired = new Date(t10.getTime() + 30 * 60_000);
    expect(tracker.snapshot(["chat_llm"], tAllExpired).services[0].status).toBe("idle");
  });

  it("caps retained samples per service at 2000 to bound memory", () => {
    const tracker = new ServiceStatusTracker();
    const now = new Date("2026-12-30T10:00:00.000Z");

    // First push 1000 failures, then 2000 successes -> older 1000 failures are evicted.
    for (let i = 0; i < 1000; i += 1) {
      tracker.record("memory_llm", false, now);
    }
    for (let i = 0; i < 2000; i += 1) {
      tracker.record("memory_llm", true, now);
    }

    expect(tracker.snapshot(["memory_llm"], now).services[0].status).toBe("ok");

    // Adding 100 failures pushes out 100 successes -> 100 / 2000 = 0.05 -> unsteady.
    for (let i = 0; i < 100; i += 1) {
      tracker.record("memory_llm", false, now);
    }
    expect(tracker.snapshot(["memory_llm"], now).services[0].status).toBe("unsteady");
  });

  it("clears all recorded samples on reset() and validates options", () => {
    const tracker = new ServiceStatusTracker({ windowMinutes: 15 });
    const now = new Date("2026-12-30T10:00:00.000Z");
    tracker.record("rerank", false, now);
    expect(tracker.snapshot(["rerank"], now)).toEqual({
      window_minutes: 15,
      services: [{ service: "rerank", status: "down" }],
    });

    tracker.reset();
    expect(tracker.snapshot(["rerank"], now)).toEqual({
      window_minutes: 15,
      services: [{ service: "rerank", status: "idle" }],
    });

    expect(() => new ServiceStatusTracker(0)).toThrow(RangeError);
    expect(() => new ServiceStatusTracker({ maxSamplesPerService: 0 })).toThrow(RangeError);
  });
});
