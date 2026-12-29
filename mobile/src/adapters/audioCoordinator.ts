// Pure TypeScript global audio arbitration state machine.
//
// Priority rule: `call > readAloud | letter | bar`.
// - A voice call preempts any non-call playback and invokes all registered `AudioContext`
//   release hooks (e.g. `react-native-audio-api` players) before opening the call audio session.
// - Non-call playback cannot preempt an active call.
// - Monotonic `sessionGeneration` tokens prevent a previous call's delayed 2-second teardown
//   from stopping the audio session of a newly dialed call.

export type AudioOwner = "call" | "readAloud" | "letter" | "bar";

export type AudioReleaseHook = () => void | Promise<void>;

export type AudioCoordinatorState = {
  owner: AudioOwner | null;
  generation: number;
};

export type AudioGrant = {
  readonly owner: AudioOwner;
  readonly generation: number;
  isCurrent(): boolean;
  release(): boolean;
};

export type AudioCoordinator = {
  acquire(owner: AudioOwner, onPreempt?: AudioReleaseHook): Promise<AudioGrant | null>;
  release(generation: number): boolean;
  isGenerationCurrent(generation: number): boolean;
  getState(): AudioCoordinatorState;
  getSessionGeneration(): number;
  getActiveOwner(): AudioOwner | null;
  registerAudioContextReleaseHook(hook: AudioReleaseHook): () => void;
  subscribe(listener: (state: AudioCoordinatorState) => void): () => void;
  reset(): void;
};

function priorityOf(owner: AudioOwner): number {
  return owner === "call" ? 2 : 1;
}

async function runSafely(fn: AudioReleaseHook | null): Promise<void> {
  if (!fn) return;
  try {
    await fn();
  } catch {
    // Release hooks must not block a higher-priority call from proceeding.
  }
}

export function createAudioCoordinator(): AudioCoordinator {
  let activeOwner: AudioOwner | null = null;
  let activePreempt: AudioReleaseHook | null = null;
  let sessionGeneration = 0;

  const preCallHooks = new Set<AudioReleaseHook>();
  const listeners = new Set<(state: AudioCoordinatorState) => void>();

  function notify(): void {
    const snapshot: AudioCoordinatorState = { owner: activeOwner, generation: sessionGeneration };
    for (const listener of Array.from(listeners)) {
      listener(snapshot);
    }
  }

  function release(generation: number): boolean {
    if (generation !== sessionGeneration || activeOwner === null) {
      return false;
    }
    activeOwner = null;
    activePreempt = null;
    notify();
    return true;
  }

  async function acquire(owner: AudioOwner, onPreempt?: AudioReleaseHook): Promise<AudioGrant | null> {
    if (activeOwner !== null && priorityOf(owner) < priorityOf(activeOwner)) {
      return null;
    }

    const previousPreempt = activePreempt;
    const generation = ++sessionGeneration;
    activeOwner = owner;
    activePreempt = onPreempt ?? null;
    notify();

    await runSafely(previousPreempt);

    // If another acquire ran while awaiting preemption, this grant is already superseded.
    if (sessionGeneration !== generation) {
      return null;
    }

    if (owner === "call") {
      await Promise.all(Array.from(preCallHooks, (hook) => runSafely(hook)));
      if (sessionGeneration !== generation) {
        return null;
      }
    }

    return {
      owner,
      generation,
      isCurrent: () => sessionGeneration === generation && activeOwner === owner,
      release: () => release(generation),
    };
  }

  return {
    acquire,
    release,
    isGenerationCurrent: (generation: number) => generation === sessionGeneration,
    getState: () => ({ owner: activeOwner, generation: sessionGeneration }),
    getSessionGeneration: () => sessionGeneration,
    getActiveOwner: () => activeOwner,
    registerAudioContextReleaseHook(hook: AudioReleaseHook): () => void {
      preCallHooks.add(hook);
      return () => {
        preCallHooks.delete(hook);
      };
    },
    subscribe(listener: (state: AudioCoordinatorState) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset(): void {
      activeOwner = null;
      activePreempt = null;
      sessionGeneration += 1;
      preCallHooks.clear();
      notify();
    },
  };
}

export const audioCoordinator = createAudioCoordinator();

export const acquireAudio = audioCoordinator.acquire;
export const releaseAudio = audioCoordinator.release;
export const isGenerationCurrent = audioCoordinator.isGenerationCurrent;
export const getSessionGeneration = audioCoordinator.getSessionGeneration;
export const getActiveAudioOwner = audioCoordinator.getActiveOwner;
export const registerAudioContextReleaseHook = audioCoordinator.registerAudioContextReleaseHook;
export const subscribeAudioCoordinator = audioCoordinator.subscribe;
export const resetAudioCoordinator = audioCoordinator.reset;
