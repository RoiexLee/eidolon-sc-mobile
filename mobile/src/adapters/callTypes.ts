// Pure speaking-event constants shared with upstream `standDirection.ts` without pulling native
// WebRTC / Notifee modules into Node-only upstream domain tests.

export const SPEAKING = [
  "bot-started-speaking",
  "bot-stopped-speaking",
  "user-started-speaking",
  "user-stopped-speaking",
] as const;

export type Speaking = { type: (typeof SPEAKING)[number] };
