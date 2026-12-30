// Internal symbol & interface allowing `LocalRouter` to return in-process SSE `AsyncIterable<T>`
// directly to `apiTransport.native.ts` without depending on Hermes-missing global `ReadableStream`
// or doing pointless JSON->UTF8->JSON round-trips.

export const LOCAL_SSE_STREAM = Symbol("eidolon.localSseStream");

export interface LocalSsePayload<T = unknown> {
  stream: AsyncIterable<T>;
  abort: () => void;
}

export interface LocalTransportResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
  readonly [LOCAL_SSE_STREAM]?: LocalSsePayload<unknown>;
}

export function isLocalSseResponse<T>(
  res: unknown,
): res is LocalTransportResponse & { [LOCAL_SSE_STREAM]: LocalSsePayload<T> } {
  return (
    typeof res === "object" &&
    res !== null &&
    LOCAL_SSE_STREAM in res &&
    Boolean((res as LocalTransportResponse)[LOCAL_SSE_STREAM])
  );
}
