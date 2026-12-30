import { FormEvent, useEffect, useId, useState } from "react";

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
  getRuntimeMode,
  isNativeWebView,
  onNativeMessageType,
} from "../bridge/transportClient";

/**
 * 纯本地模式专用的「外部静态资源源（可选）」配置节，位于「设置 → 外观」底部。
 * 严格沿用原版 SettingsSection / Field / Input / Button 风格；切换到自托管远程模式时隐藏。
 */
export function ExternalAssetSourceSection() {
  const inWebView = isNativeWebView();
  const { reload } = useDirectory();
  const [isLocalMode, setIsLocalMode] = useState(!inWebView);
  const [savedUrl, setSavedUrl] = useState<string | null>(() => readLocalAssetSourceUrl());
  const [draft, setDraft] = useState<string>(() => readLocalAssetSourceUrl() ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const inputId = useId();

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
    <SettingsSection
      title="外部静态资源源（可选）"
      description="填入你自托管或镜像的立绘与音频资源地址（如 MinIO 桶地址），即可在纯本地开启角色 Spine 立绘换衣装、酒吧音效与信件配乐；留空则仅使用内置轻量化资源。"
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
  );
}
