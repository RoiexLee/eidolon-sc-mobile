import { describe, expect, it, vi } from "vitest";

import { createAudioCoordinator } from "@mobile/adapters/audioCoordinator";

describe("audioCoordinator", () => {
  it("enforces priority: call preempts non-call playback and invokes AudioContext release hooks", async () => {
    const coordinator = createAudioCoordinator();
    const stopReadAloud = vi.fn();
    const releaseAudioCtx = vi.fn();

    coordinator.registerAudioContextReleaseHook(releaseAudioCtx);

    const readGrant = await coordinator.acquire("readAloud", stopReadAloud);
    expect(readGrant).not.toBeNull();
    expect(coordinator.getActiveOwner()).toBe("readAloud");

    const callGrant = await coordinator.acquire("call");
    expect(callGrant).not.toBeNull();
    expect(stopReadAloud).toHaveBeenCalledTimes(1);
    expect(releaseAudioCtx).toHaveBeenCalledTimes(1);
    expect(coordinator.getActiveOwner()).toBe("call");
    expect(readGrant?.isCurrent()).toBe(false);
    expect(callGrant?.isCurrent()).toBe(true);

    // Non-call playback cannot preempt an active call.
    expect(await coordinator.acquire("readAloud")).toBeNull();
    expect(await coordinator.acquire("letter")).toBeNull();
    expect(await coordinator.acquire("bar")).toBeNull();
    expect(coordinator.getActiveOwner()).toBe("call");
  });

  it("prevents stale delayed teardown from releasing a newly dialed call via sessionGeneration", async () => {
    const coordinator = createAudioCoordinator();

    const firstCall = await coordinator.acquire("call");
    expect(firstCall).not.toBeNull();
    const firstGen = firstCall!.generation;

    // User immediately redials before the previous call's 2 s release timer fires.
    const secondCall = await coordinator.acquire("call");
    expect(secondCall).not.toBeNull();
    const secondGen = secondCall!.generation;
    expect(secondGen).toBeGreaterThan(firstGen);

    // Stale timer from first call checks generation & attempts release: must be ignored.
    expect(coordinator.isGenerationCurrent(firstGen)).toBe(false);
    expect(firstCall!.release()).toBe(false);
    expect(coordinator.getActiveOwner()).toBe("call");
    expect(coordinator.isGenerationCurrent(secondGen)).toBe(true);

    // Second call's own release succeeds cleanly.
    expect(secondCall!.release()).toBe(true);
    expect(coordinator.getActiveOwner()).toBeNull();
  });

  it("allows peer non-call owners to preempt each other cleanly", async () => {
    const coordinator = createAudioCoordinator();
    const stopBar = vi.fn();

    const barGrant = await coordinator.acquire("bar", stopBar);
    expect(barGrant?.isCurrent()).toBe(true);

    const letterGrant = await coordinator.acquire("letter");
    expect(stopBar).toHaveBeenCalledTimes(1);
    expect(barGrant?.isCurrent()).toBe(false);
    expect(letterGrant?.isCurrent()).toBe(true);
  });
});
