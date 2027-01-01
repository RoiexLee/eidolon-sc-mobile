import { ChangeEvent, FormEvent, useEffect, useId, useRef, useState } from "react";

import { SettingsSection } from "@/components/app/SettingsSection";
import { useDirectory } from "@/components/conversations/ConversationDirectory";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { SuccessIcon } from "@/theme/icons";

import {
  clearLocalAssetSourceUrl,
  pushAssetSourceUrlToBackend,
  readLocalAssetSourceUrl,
  saveLocalAssetSourceUrl,
  validateLocalAssetSourceUrl,
} from "../bridge/localAssetSource";
import {
  fetchLocalPacksStatus,
  getCachedLocalPacksStatus,
  importLocalPackFromUrl,
  pickAndImportLocalPackNative,
  removeLocalPack,
  subscribeLocalPacksStatus,
  uploadLocalPackFile,
  type LocalPackKind,
  type LocalPacksStatus,
} from "../bridge/localPacksClient";
import {
  getRuntimeMode,
  isNativeWebView,
  onNativeMessageType,
} from "../bridge/transportClient";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * 纯本地模式专用的「本地离线素材与剧情库」+「外部静态资源源（可选）」配置节，
 * 位于「设置 → 外观」底部。严格沿用原版 SettingsSection / Field / Input / Button 风格；
 * 切换到自托管远程模式时隐藏。
 */
export function ExternalAssetSourceSection() {
  const inWebView = isNativeWebView();
  const { reload } = useDirectory();
  const [isLocalMode, setIsLocalMode] = useState(!inWebView);

  // Local offline packs state
  const [packs, setPacks] = useState<LocalPacksStatus>(() => getCachedLocalPacksStatus());
  const [packBusy, setPackBusy] = useState(false);
  const [packProgress, setPackProgress] = useState<string | null>(null);
  const [packError, setPackError] = useState<string | null>(null);
  const [packNotice, setPackNotice] = useState<string | null>(null);
  const [packUrlDraft, setPackUrlDraft] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const packUrlInputId = useId();

  // External static asset source URL state
  const [savedUrl, setSavedUrl] = useState<string | null>(() => readLocalAssetSourceUrl());
  const [draft, setDraft] = useState<string>(() => readLocalAssetSourceUrl() ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inputId = useId();

  useEffect(() => {
    const offPacks = subscribeLocalPacksStatus((next) => setPacks(next));
    void fetchLocalPacksStatus();
    return offPacks;
  }, []);

  useEffect(() => {
    if (!inWebView) {
      setIsLocalMode(true);
      return;
    }
    let active = true;
    const off = onNativeMessageType("runtime.mode", (msg) => {
      if (active) setIsLocalMode(msg.mode === "local");
    });
    getRuntimeMode().then(
      (snapshot) => {
        if (active) setIsLocalMode(snapshot.mode === "local");
      },
      () => {
        if (active) setIsLocalMode(false);
      },
    );
    return () => {
      active = false;
      off();
    };
  }, [inWebView]);

  if (!isLocalMode) return null;

  async function handlePickClick() {
    if (packBusy) return;
    if (!inWebView) {
      fileInputRef.current?.click();
      return;
    }

    setPackError(null);
    setPackNotice(null);
    setPackBusy(true);
    setPackProgress("正在打开文件选择器…");
    try {
      const outcome = await pickAndImportLocalPackNative({
        onProgress: (percent, phase, detail) => {
          if (detail) {
            setPackProgress(detail);
          } else {
            setPackProgress(phase === "picking" ? "正在打开文件选择器…" : `正在安装 ${percent}%…`);
          }
        },
      });
      if (outcome.canceled) return;
      setPacks(outcome.result.status);
      const label = outcome.result.installedKinds
        .map((k) => (k === "stand" ? "立绘包" : k === "audio" ? "酒吧与信件音频包" : "原作剧情库"))
        .join("、");
      setPackNotice(`已导入本地${label}，离线即可生效。`);
      reload();
    } catch (err) {
      setPackError(err instanceof Error ? err.message : "导入失败，请确认文件格式正确");
    } finally {
      setPackBusy(false);
      setPackProgress(null);
    }
  }

  async function handleFileSelected(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || packBusy) return;

    setPackError(null);
    setPackNotice(null);
    setPackBusy(true);
    setPackProgress("准备导入…");
    try {
      const result = await uploadLocalPackFile(file, {
        onProgress: (percent, phase) => {
          setPackProgress(phase === "uploading" ? `正在导入 ${percent}%…` : "正在校验并安装…");
        },
      });
      setPacks(result.status);
      const label = result.installedKinds
        .map((k) => (k === "stand" ? "立绘包" : k === "audio" ? "酒吧与信件音频包" : "原作剧情库"))
        .join("、");
      setPackNotice(`已导入本地${label}，离线即可生效。`);
      reload();
    } catch (err) {
      setPackError(err instanceof Error ? err.message : "导入失败，请确认文件格式正确");
    } finally {
      setPackBusy(false);
      setPackProgress(null);
    }
  }

  async function handleImportPackUrl(event: FormEvent) {
    event.preventDefault();
    const trimmedUrl = packUrlDraft.trim();
    if (!trimmedUrl || packBusy) return;
    const checked = validateLocalAssetSourceUrl(trimmedUrl);
    if (!checked.ok) {
      setPackError(checked.reason);
      return;
    }

    setPackError(null);
    setPackNotice(null);
    setPackBusy(true);
    setPackProgress("正在下载并安装素材包…");
    try {
      const result = await importLocalPackFromUrl(checked.url);
      setPacks(result.status);
      setPackUrlDraft("");
      const label = result.installedKinds
        .map((k) => (k === "stand" ? "立绘包" : k === "audio" ? "酒吧与信件音频包" : "原作剧情库"))
        .join("、");
      setPackNotice(`已从链接下载并安装本地${label}。`);
      reload();
    } catch (err) {
      setPackError(err instanceof Error ? err.message : "下载导入失败，请检查链接是否可访问");
    } finally {
      setPackBusy(false);
      setPackProgress(null);
    }
  }

  async function handleRemovePack(kind: LocalPackKind) {
    if (packBusy) return;
    setPackError(null);
    setPackNotice(null);
    setPackBusy(true);
    try {
      const next = await removeLocalPack(kind);
      setPacks(next);
      const label = kind === "stand" ? "立绘包" : kind === "audio" ? "音频包" : "剧情库";
      setPackNotice(`已清除本地${label}并释放存储空间。`);
      reload();
    } catch (err) {
      setPackError(err instanceof Error ? err.message : "清除失败，请稍后重试");
    } finally {
      setPackBusy(false);
    }
  }

  const trimmed = draft.trim();
  const isDirty = trimmed !== (savedUrl ?? "");
  const canSave = !busy && isDirty && (trimmed.length > 0 || savedUrl !== null);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!canSave) return;
    setError(null);
    setNotice(null);

    if (!trimmed) {
      await handleClear();
      return;
    }

    const checked = validateLocalAssetSourceUrl(trimmed);
    if (!checked.ok) {
      setError(checked.reason);
      return;
    }

    setBusy(true);
    try {
      const normalized = saveLocalAssetSourceUrl(checked.url);
      await pushAssetSourceUrlToBackend(normalized);
      setSavedUrl(normalized);
      setDraft(normalized ?? "");
      setNotice("已保存外部静态资源源。");
      reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败，请检查资源源地址");
    } finally {
      setBusy(false);
    }
  }

  async function handleClear() {
    if (busy) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      clearLocalAssetSourceUrl();
      await pushAssetSourceUrlToBackend(null);
      setSavedUrl(null);
      setDraft("");
      setNotice("已清除外部静态资源源，将仅使用内置轻量化资源。");
      reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "清除失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <SettingsSection
        title="本地离线素材与剧情库"
        description="将用电脑脚本打包好的立绘包（.zip）、酒吧与信件音频包（.zip）或原作剧情库（.sqlite）导入到本机后，无需连接电脑或服务器即可完全离线使用。"
      >
        {packs.recoveryError && (
          <Alert role="alert" variant="destructive">
            <AlertTitle>{packs.recoveryError}</AlertTitle>
          </Alert>
        )}
        {packNotice && (
          <Alert role="status">
            <SuccessIcon />
            <AlertTitle>{packNotice}</AlertTitle>
          </Alert>
        )}

        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-2 rounded-lg border border-border/60 p-3 text-sm">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="font-medium">Spine 立绘包</div>
                <div className="text-muted-foreground text-xs">
                  {packs.stand.installed
                    ? `已安装 ${packs.stand.idolIds.length} 位角色 · ${packs.stand.outfitCount} 套衣装（${formatSize(packs.stand.totalBytes)}）`
                    : "未安装（支持全量或按角色精选 .zip）"}
                </div>
              </div>
              {packs.stand.installed && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={packBusy}
                  onClick={() => void handleRemovePack("stand")}
                >
                  清除
                </Button>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-border/40 pt-2">
              <div className="min-w-0">
                <div className="font-medium">酒吧与信件音频包</div>
                <div className="text-muted-foreground text-xs">
                  {packs.audio.installed
                    ? `已安装 ${packs.audio.barTrackCount} 首酒吧曲目 · ${packs.audio.barSfxCount} 项音效 · ${packs.audio.letterMusicCount} 首信件配乐（${formatSize(packs.audio.totalBytes)}）`
                    : "未安装（支持 bar/ 与 letters/music/ 打包 .zip）"}
                </div>
              </div>
              {packs.audio.installed && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={packBusy}
                  onClick={() => void handleRemovePack("audio")}
                >
                  清除
                </Button>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-border/40 pt-2">
              <div className="min-w-0">
                <div className="font-medium">原作剧情库</div>
                <div className="text-muted-foreground text-xs">
                  {packs.stories.installed
                    ? `已安装 ${packs.stories.episodeCount} 集剧情 · 覆盖 ${packs.stories.characterCount} 位角色（${formatSize(packs.stories.totalBytes)}）`
                    : "未安装（导入 .sqlite 后对话可按需回忆原作剧情）"}
                </div>
              </div>
              {packs.stories.installed && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={packBusy}
                  onClick={() => void handleRemovePack("stories")}
                >
                  清除
                </Button>
              )}
            </div>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept=".zip,.sqlite,.db,application/zip,application/octet-stream"
            className="hidden"
            onChange={(e) => void handleFileSelected(e)}
          />

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              disabled={packBusy}
              aria-busy={packBusy}
              onClick={() => void handlePickClick()}
            >
              {packBusy && <Spinner data-icon="inline-start" aria-hidden />}
              {packProgress ?? "选择本地素材包 / 剧情库导入"}
            </Button>
          </div>

          <form onSubmit={handleImportPackUrl} className="flex flex-col gap-2">
            <Field className="max-w-100" data-invalid={packError ? true : undefined}>
              <FieldLabel htmlFor={packUrlInputId}>或从局域网 / 直链下载并离线安装（适合大体积全量包）</FieldLabel>
              <div className="flex gap-2">
                <Input
                  id={packUrlInputId}
                  type="url"
                  inputMode="url"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder="http://192.168.x.x:8080/eidolon-stand-pack.zip"
                  value={packUrlDraft}
                  disabled={packBusy}
                  onChange={(e) => {
                    setPackUrlDraft(e.target.value);
                    setPackError(null);
                  }}
                />
                <Button
                  type="submit"
                  variant="outline"
                  disabled={packBusy || !packUrlDraft.trim()}
                >
                  下载安装
                </Button>
              </div>
              {packError && <FieldError>{packError}</FieldError>}
            </Field>
          </form>
        </div>
      </SettingsSection>

      <SettingsSection
        title="外部静态资源源（可选）"
        description="若不想占用手机本地存储，也可直接填入你自托管或镜像的立绘与音频资源地址（如 MinIO 桶地址）；已导入本地包的角色与音频会优先走本地离线文件。"
      >
        {notice && (
          <Alert role="status">
            <SuccessIcon />
            <AlertTitle>{notice}</AlertTitle>
          </Alert>
        )}
        <form onSubmit={onSubmit} className="flex flex-col gap-4">
          <Field className="max-w-100" data-invalid={error ? true : undefined}>
            <FieldLabel htmlFor={inputId}>资源源地址</FieldLabel>
            <Input
              id={inputId}
              type="url"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="https://assets.example.com 或 http://localhost:9000/eidolon-stand"
              value={draft}
              disabled={busy}
              onChange={(e) => {
                setDraft(e.target.value);
                setError(null);
                setNotice(null);
              }}
            />
            {error && <FieldError>{error}</FieldError>}
          </Field>

          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={!canSave} aria-busy={busy}>
              {busy && <Spinner data-icon="inline-start" aria-hidden />}
              保存
            </Button>
            {savedUrl !== null && (
              <Button type="button" variant="ghost" disabled={busy} onClick={() => void handleClear()}>
                清除
              </Button>
            )}
          </div>
        </form>
      </SettingsSection>
    </>
  );
}
