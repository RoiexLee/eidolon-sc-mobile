import { FormEvent, useEffect, useId, useState } from "react";

import { FailureNotice } from "@/components/app/FailureNotice";
import { SettingsSection } from "@/components/app/SettingsSection";
import { useDirectory } from "@/components/conversations/ConversationDirectory";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Spinner } from "@/components/ui/spinner";
import { toFailure, type Failure } from "@/lib/failure";
import { SuccessIcon } from "@/theme/icons";

import {
  getRuntimeMode,
  isNativeWebView,
  setRuntimeMode,
  type RuntimeModeKind,
} from "../bridge/transportClient";

/**
 * 仅在原生移动壳 WebView 下出现在「设置 → 登录与数据」末尾的运行模式小节：
 * 严格沿用原版 SettingsSection / RadioGroup / Input / Button，无额外卡片与装饰。
 */
export function RuntimeModeSection() {
  const inWebView = isNativeWebView();
  const { hangUp, reload } = useDirectory();
  const [savedMode, setSavedMode] = useState<RuntimeModeKind>("local");
  const [savedUrl, setSavedUrl] = useState("");
  const [mode, setMode] = useState<RuntimeModeKind>("local");
  const [serverUrl, setServerUrl] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);

  const localId = useId();
  const remoteId = useId();
  const urlId = useId();

  useEffect(() => {
    if (!inWebView) return;
    let active = true;
    getRuntimeMode().then(
      (snapshot) => {
        if (!active) return;
        setSavedMode(snapshot.mode);
        setSavedUrl(snapshot.serverUrl ?? "");
        setMode(snapshot.mode);
        setServerUrl(snapshot.serverUrl ?? "");
        setLoaded(true);
      },
      (err) => {
        if (!active) return;
        setFailure(toFailure(err));
        setLoaded(true);
      },
    );
    return () => {
      active = false;
    };
  }, [inWebView]);

  if (!inWebView) return null;

  const trimmedUrl = serverUrl.trim();
  const isDirty = mode !== savedMode || (mode === "remote" && trimmedUrl !== savedUrl);
  const canSubmit = loaded && !busy && isDirty && (mode === "local" || trimmedUrl.length > 0);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setNotice(null);
    setFailure(null);
    try {
      await hangUp();
      const updated = await setRuntimeMode(mode, mode === "remote" ? trimmedUrl : null);
      setSavedMode(updated.mode);
      setSavedUrl(updated.serverUrl ?? "");
      setMode(updated.mode);
      setServerUrl(updated.serverUrl ?? "");
      setNotice(
        updated.mode === "local" ? "已切换为纯本地独立运行。" : "已切换为连接自托管服务器。",
      );
      reload();
    } catch (err) {
      setFailure(toFailure(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsSection
      title="运行模式"
      description="选择在本机独立运行，或连接自托管的 Eidolon-SC 服务器。"
    >
      {notice && (
        <Alert role="status">
          <SuccessIcon />
          <AlertTitle>{notice}</AlertTitle>
        </Alert>
      )}
      {failure && <FailureNotice failure={failure} />}
      <form onSubmit={onSubmit} className="flex flex-col gap-4">
        <RadioGroup
          value={mode}
          onValueChange={(next) => {
            if (next === "local" || next === "remote") {
              setMode(next);
              setNotice(null);
              setFailure(null);
            }
          }}
        >
          <FieldGroup className="gap-3">
            <Field orientation="horizontal">
              <RadioGroupItem id={localId} value="local" disabled={busy} />
              <div className="flex flex-col gap-0.5">
                <FieldLabel htmlFor={localId}>纯本地独立运行</FieldLabel>
                <FieldDescription>
                  对话记录与好感度仅保存在本机，使用「自带密钥」直接连接模型。
                </FieldDescription>
              </div>
            </Field>
            <Field orientation="horizontal">
              <RadioGroupItem id={remoteId} value="remote" disabled={busy} />
              <div className="flex flex-col gap-0.5">
                <FieldLabel htmlFor={remoteId}>连接自托管服务器</FieldLabel>
                <FieldDescription>
                  连接到你自己的 Eidolon-SC 服务端，同步账号数据与服务端功能。
                </FieldDescription>
              </div>
            </Field>
          </FieldGroup>
        </RadioGroup>

        {mode === "remote" && (
          <Field className="max-w-100">
            <FieldLabel htmlFor={urlId}>服务器地址</FieldLabel>
            <Input
              id={urlId}
              type="url"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="https://eidolon.example.com"
              value={serverUrl}
              disabled={busy}
              onChange={(e) => setServerUrl(e.target.value)}
            />
          </Field>
        )}

        <div>
          <Button type="submit" disabled={!canSubmit} aria-busy={busy}>
            {busy && <Spinner data-icon="inline-start" aria-hidden />}
            保存
          </Button>
        </div>
      </form>
    </SettingsSection>
  );
}
