// Lightweight in-process event bus coordinating live UI refreshes across tabs and nested screens
// (appearance SCSP avatars toggle, own-keys changes, rewards/achievements seen, list preferences).

export type AppEventTopic =
  | "appearance"
  | "own-keys"
  | "rewards"
  | "achievements"
  | "profile"
  | "conversations"
  | "account";

type Listener = () => void;

const listeners = new Map<AppEventTopic, Set<Listener>>();

export function emitAppEvent(topic: AppEventTopic): void {
  const set = listeners.get(topic);
  if (!set) return;
  for (const fn of Array.from(set)) {
    try {
      fn();
    } catch {
      // Isolate individual subscriber errors.
    }
  }
}

export function subscribeAppEvent(topic: AppEventTopic, listener: Listener): () => void {
  let set = listeners.get(topic);
  if (!set) {
    set = new Set();
    listeners.set(topic, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
}
