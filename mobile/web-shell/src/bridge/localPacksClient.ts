// Client for standalone local offline asset packs (Spine stands, VA-283 bar & letter audio,
// and read-only story corpus SQLite) with chunked upload progress and reactive status cache.

import { api } from "@/lib/api";
import {
  createEmptyLocalPacksStatus,
  DEFAULT_LOCAL_PACK_CHUNK_BYTES,
  LOCAL_PACK_FILES_PREFIX,
  type LocalPackImportResult,
  type LocalPackKind,
  type LocalPacksStatus,
} from "@mobile/engine/localPacks/packTypes";

import { pickAndImportNativePack } from "./transportClient";

export { LOCAL_PACK_FILES_PREFIX, type LocalPackKind, type LocalPacksStatus };

type Listener = (status: LocalPacksStatus) => void;

let cachedStatus: LocalPacksStatus = createEmptyLocalPacksStatus();
const listeners = new Set<Listener>();

function updateCache(next: LocalPacksStatus): LocalPacksStatus {
  cachedStatus = next;
  for (const listener of Array.from(listeners)) {
    try {
      listener(next);
    } catch {
      // Isolate listener errors.
    }
  }
  return next;
}

export function getCachedLocalPacksStatus(): LocalPacksStatus {
  return cachedStatus;
}

export function subscribeLocalPacksStatus(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

async function readErrorDetail(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { detail?: unknown };
    if (typeof body?.detail === "string" && body.detail.trim()) {
      return body.detail.trim();
    }
  } catch {
    // Ignore non-JSON error body.
  }
  return fallback;
}

export async function fetchLocalPacksStatus(): Promise<LocalPacksStatus> {
  try {
    const res = await api("/api/local/packs", { method: "GET" });
    if (!res.ok) return cachedStatus;
    const data = (await res.json()) as LocalPacksStatus;
    if (data && typeof data === "object" && data.stand && data.audio && data.stories) {
      return updateCache(data);
    }
  } catch {
    // Keep last cached status on transient transport errors.
  }
  return cachedStatus;
}

export async function uploadLocalPackFile(
  file: File,
  opts?: {
    kind?: LocalPackKind;
    onProgress?: (percent: number, phase: "uploading" | "installing") => void;
  },
): Promise<LocalPackImportResult> {
  const startRes = await api("/api/local/packs/upload/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      filename: file.name,
      total_bytes: file.size,
      ...(opts?.kind ? { kind: opts.kind } : {}),
    }),
  });
  if (!startRes.ok) {
    throw new Error(await readErrorDetail(startRes, "无法初始化素材包导入"));
  }
  const started = (await startRes.json()) as { upload_id: string; chunk_size?: number };
  const uploadId = started.upload_id;
  const chunkSize = Math.max(
    256 * 1024,
    started.chunk_size ?? DEFAULT_LOCAL_PACK_CHUNK_BYTES,
  );

  try {
    const total = Math.max(1, file.size);
    let offset = 0;
    while (offset < file.size) {
      const slice = file.slice(offset, Math.min(file.size, offset + chunkSize));
      const buf = new Uint8Array(await slice.arrayBuffer());
      const chunkRes = await api(
        `/api/local/packs/upload/${encodeURIComponent(uploadId)}/chunk`,
        {
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
          body: buf,
        },
      );
      if (!chunkRes.ok) {
        throw new Error(await readErrorDetail(chunkRes, "上传素材包分片失败"));
      }
      offset += buf.byteLength;
      opts?.onProgress?.(Math.min(95, Math.round((offset / total) * 95)), "uploading");
    }

    opts?.onProgress?.(98, "installing");
    const commitRes = await api(
      `/api/local/packs/upload/${encodeURIComponent(uploadId)}/commit`,
      { method: "POST" },
    );
    if (!commitRes.ok) {
      throw new Error(await readErrorDetail(commitRes, "校验并安装素材包失败"));
    }
    const result = (await commitRes.json()) as LocalPackImportResult;
    if (result.status) {
      updateCache(result.status);
    }
    opts?.onProgress?.(100, "installing");
    return result;
  } catch (err) {
    void api(`/api/local/packs/upload/${encodeURIComponent(uploadId)}`, {
      method: "DELETE",
    }).catch(() => {});
    throw err;
  }
}

export async function importLocalPackFromUrl(
  url: string,
  kind?: LocalPackKind,
): Promise<LocalPackImportResult> {
  const res = await api("/api/local/packs/import-url", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url, ...(kind ? { kind } : {}) }),
  });
  if (!res.ok) {
    throw new Error(await readErrorDetail(res, "从链接下载安装素材包失败"));
  }
  const result = (await res.json()) as LocalPackImportResult;
  if (result.status) {
    updateCache(result.status);
  }
  return result;
}

export async function pickAndImportLocalPackNative(opts?: {
  kind?: LocalPackKind;
  onProgress?: (percent: number, phase: "picking" | "installing", detail?: string) => void;
}): Promise<{ canceled: true } | { canceled: false; result: LocalPackImportResult }> {
  const outcome = await pickAndImportNativePack(opts);
  if (!outcome.canceled && outcome.result.status) {
    updateCache(outcome.result.status);
  }
  return outcome;
}

export async function removeLocalPack(kind: LocalPackKind): Promise<LocalPacksStatus> {
  const res = await api(`/api/local/packs/${kind}`, { method: "DELETE" });
  if (!res.ok) {
    throw new Error(await readErrorDetail(res, "删除本地素材包失败"));
  }
  const status = (await res.json()) as LocalPacksStatus;
  return updateCache(status);
}
