// Sliding-window service health tracker aligned with `frontend/src/lib/serviceStatus.ts`
// and `backend/src/eidolon/service_status.py`.

import type { ServiceStatus, Status, StatusService } from "@/lib/serviceStatus";

export type { ServiceStatus, Status, StatusService };

/** Canonical display order matching upstream `SERVICE_NAMES` / `STATUS_SERVICES`. */
export const STATUS_SERVICES: readonly StatusService[] = [
  "chat_llm",
  "memory_llm",
  "tts",
  "stt",
  "judge",
  "embedding",
  "rerank",
  "image",
] as const;

export const DEFAULT_WINDOW_MINUTES = 30;
export const UNSTEADY_AT = 0.05;
export const DOWN_AT = 0.5;
export const MAX_SAMPLES_PER_SERVICE = 2000;

interface CallSample {
  atMs: number;
  ok: boolean;
}

export interface ServiceStatusTrackerOptions {
  windowMinutes?: number;
  maxSamplesPerService?: number;
}

export class ServiceStatusTracker {
  readonly windowMinutes: number;
  private readonly windowMs: number;
  private readonly maxSamplesPerService: number;
  private readonly samples = new Map<StatusService, CallSample[]>();

  constructor(options: number | ServiceStatusTrackerOptions = DEFAULT_WINDOW_MINUTES) {
    const windowMinutes =
      typeof options === "number"
        ? options
        : (options.windowMinutes ?? DEFAULT_WINDOW_MINUTES);
    const maxSamples =
      typeof options === "number"
        ? MAX_SAMPLES_PER_SERVICE
        : (options.maxSamplesPerService ?? MAX_SAMPLES_PER_SERVICE);

    if (!Number.isFinite(windowMinutes) || windowMinutes <= 0) {
      throw new RangeError(`windowMinutes must be a positive number, got ${windowMinutes}`);
    }
    if (!Number.isInteger(maxSamples) || maxSamples <= 0) {
      throw new RangeError(`maxSamplesPerService must be a positive integer, got ${maxSamples}`);
    }

    this.windowMinutes = windowMinutes;
    this.windowMs = windowMinutes * 60_000;
    this.maxSamplesPerService = maxSamples;
  }

  /** Records a single service call outcome and evicts expired / overflow samples. */
  record(service: StatusService, ok: boolean, now: Date = new Date()): void {
    const nowMs = now.getTime();
    const list = this.samples.get(service) ?? [];
    list.push({ atMs: nowMs, ok });
    const pruned = this.pruneSamples(list, nowMs);
    if (pruned.length === 0) {
      this.samples.delete(service);
    } else {
      this.samples.set(service, pruned);
    }
  }

  /**
   * Computes current health snapshot over the sliding window for the configured services,
   * strictly in upstream `STATUS_SERVICES` order.
   */
  snapshot(
    configured: ReadonlySet<StatusService> | readonly StatusService[],
    now: Date = new Date(),
  ): ServiceStatus {
    const nowMs = now.getTime();
    const configuredSet =
      configured instanceof Set ? configured : new Set<StatusService>(configured);
    const services: { service: StatusService; status: Status }[] = [];

    for (const service of STATUS_SERVICES) {
      if (!configuredSet.has(service)) continue;
      const existing = this.samples.get(service);
      if (!existing || existing.length === 0) {
        services.push({ service, status: "idle" });
        continue;
      }

      const active = this.pruneSamples(existing, nowMs);
      if (active.length === 0) {
        this.samples.delete(service);
        services.push({ service, status: "idle" });
        continue;
      }
      this.samples.set(service, active);

      const made = active.length;
      let failed = 0;
      for (let i = 0; i < made; i += 1) {
        if (!active[i].ok) failed += 1;
      }
      const rate = failed / made;
      const status: Status =
        rate >= DOWN_AT ? "down" : rate >= UNSTEADY_AT ? "unsteady" : "ok";
      services.push({ service, status });
    }

    return {
      window_minutes: this.windowMinutes,
      services,
    };
  }

  /** Clears all recorded call samples across every service. */
  reset(): void {
    this.samples.clear();
  }

  private pruneSamples(list: CallSample[], nowMs: number): CallSample[] {
    // Strictly after `now - window` (matching backend `WHERE at > ?`).
    const cutoffMs = nowMs - this.windowMs;
    const withinWindow = list.filter((sample) => sample.atMs > cutoffMs);
    if (withinWindow.length > this.maxSamplesPerService) {
      return withinWindow.slice(withinWindow.length - this.maxSamplesPerService);
    }
    return withinWindow;
  }
}

export function createServiceStatusTracker(
  options?: number | ServiceStatusTrackerOptions,
): ServiceStatusTracker {
  return new ServiceStatusTracker(options);
}
