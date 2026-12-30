import { FormEvent, useEffect, useId, useState, type ReactNode } from "react";

import { FailureNotice } from "@/components/app/FailureNotice";
import { ModelChoiceField } from "@/components/app/ModelChoiceField";
import { SettingsSection } from "@/components/app/SettingsSection";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { copy } from "@/i18n";
import { api, json } from "@/lib/api";
import { toFailure, type Failure } from "@/lib/failure";
import { canKeepOwnKeys, last4 } from "@/lib/localOwnKeys";
import { cn } from "@/lib/utils";
import type {
  EmbeddingProvider,
  JudgeBailianRegion,
  JudgeOpenAiProtocol,
  JudgeProvider,
  LocalEmbeddingConfig,
  LocalEnhancementKeys,
  LocalJudgeConfig,
  LocalRerankConfig,
  RerankProvider,
} from "@mobile/engine/enhancement/types";

import {
  pushEnhancementKeysToBackend,
  readLocalEnhancementKeys,
  removeLocalEnhancementKey,
  saveLocalEnhancementKey,
} from "../bridge/localEnhancementKeys";
import { getRuntimeMode, isNativeWebView } from "../bridge/transportClient";

const ownKeysCopy = copy.settings.ownKeys;

const DEFAULT_JEV_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_JEV_MODEL = "typesafe/jev-1.16";
const DEFAULT_CLOUDFLARE_MODEL = "clef-flash";
const DEFAULT_BAILIAN_MODEL = "decision-model-preview";
const DEFAULT_BAILIAN_REGION: JudgeBailianRegion = "beijing";
const DEFAULT_GEMINI_JUDGE_MODEL = "gemini-decision-2";

const DEFAULT_SILICONFLOW_BASE_URL = "https://api.siliconflow.cn/v1";
const DEFAULT_SILICONFLOW_EMBEDDING_MODEL = "Qwen/Qwen3-Embedding-0.6B";
const DEFAULT_GEMINI_EMBEDDING_MODEL = "gemini-embedding-2";
const DEFAULT_GEMINI_EMBEDDING_DIMENSIONS = 1536;
const DEFAULT_SILICONFLOW_RERANK_MODEL = "Qwen/Qwen3-Reranker-0.6B";

const JUDGE_PROVIDER_LABELS: Record<JudgeProvider, string> = {
  jev: "OpenRouter / Jev (System One)",
  cloudflare: "Cloudflare Workers AI (Clef)",
  bailian: "阿里云百炼 (Decision Model)",
  gemini: "Google Gemini Decisions",
  "openai-compat": "通用快模型（OpenAI / Anthropic 兼容）",
};

const JUDGE_PROVIDER_OPTIONS: { value: JudgeProvider; label: string }[] = [
  { value: "jev", label: JUDGE_PROVIDER_LABELS.jev },
  { value: "cloudflare", label: JUDGE_PROVIDER_LABELS.cloudflare },
  { value: "bailian", label: JUDGE_PROVIDER_LABELS.bailian },
  { value: "gemini", label: JUDGE_PROVIDER_LABELS.gemini },
  { value: "openai-compat", label: JUDGE_PROVIDER_LABELS["openai-compat"] },
];

const CLOUDFLARE_MODEL_OPTIONS = [
  { value: "clef-flash", label: "clef-flash" },
  { value: "clef", label: "clef" },
];

const BAILIAN_REGION_LABELS: Record<JudgeBailianRegion, string> = {
  beijing: "北京",
  singapore: "新加坡",
};

const BAILIAN_REGION_OPTIONS: { value: JudgeBailianRegion; label: string }[] = [
  { value: "beijing", label: BAILIAN_REGION_LABELS.beijing },
  { value: "singapore", label: BAILIAN_REGION_LABELS.singapore },
];

const GEMINI_JUDGE_MODEL_OPTIONS = [
  { value: "gemini-decision-2", label: "gemini-decision-2" },
  { value: "gemini-decision-1", label: "gemini-decision-1" },
];

const JUDGE_PROTOCOL_LABELS: Record<JudgeOpenAiProtocol, string> = {
  "chat-completions": ownKeysCopy.protocols["chat-completions"],
  anthropic: ownKeysCopy.protocols.anthropic,
};

const JUDGE_PROTOCOL_OPTIONS: { value: JudgeOpenAiProtocol; label: string }[] = [
  { value: "chat-completions", label: JUDGE_PROTOCOL_LABELS["chat-completions"] },
  { value: "anthropic", label: JUDGE_PROTOCOL_LABELS.anthropic },
];

const EMBEDDING_PROVIDER_LABELS: Record<EmbeddingProvider, string> = {
  siliconflow: "硅基流动 SiliconFlow",
  gemini: "Google Gemini Embedding",
  "openai-compat": "OpenAI 兼容",
};

const EMBEDDING_PROVIDER_OPTIONS: { value: EmbeddingProvider; label: string }[] = [
  { value: "siliconflow", label: EMBEDDING_PROVIDER_LABELS.siliconflow },
  { value: "gemini", label: EMBEDDING_PROVIDER_LABELS.gemini },
  { value: "openai-compat", label: EMBEDDING_PROVIDER_LABELS["openai-compat"] },
];

const RERANK_PROVIDER_LABELS: Record<RerankProvider, string> = {
  siliconflow: "硅基流动 SiliconFlow",
  "openai-compat": "自定义兼容接口",
};

const RERANK_PROVIDER_OPTIONS: { value: RerankProvider; label: string }[] = [
  { value: "siliconflow", label: RERANK_PROVIDER_LABELS.siliconflow },
  { value: "openai-compat", label: RERANK_PROVIDER_LABELS["openai-compat"] },
];

const SILICONFLOW_RERANK_MODEL_OPTIONS = [
  { value: "Qwen/Qwen3-Reranker-0.6B", label: "Qwen/Qwen3-Reranker-0.6B" },
  { value: "Qwen/Qwen3-Reranker-4B", label: "Qwen/Qwen3-Reranker-4B" },
];

type CheckNormalizedResponse = {
  base_url?: string;
  baseUrl?: string;
  model?: string;
  region?: JudgeBailianRegion;
};

function toSectionFailure(err: unknown): Failure {
  const failure = toFailure(err);
  // Already on the own-keys settings page; omit redundant "go to own keys" CTA.
  return failure.toOwnKeys ? { ...failure, toOwnKeys: false } : failure;
}

async function checkJudgeConfig(config: LocalJudgeConfig): Promise<CheckNormalizedResponse> {
  const payload: Record<string, unknown> = {
    provider: config.provider,
    api_key: config.apiKey,
    apiKey: config.apiKey,
  };
  if (config.baseUrl) {
    payload.base_url = config.baseUrl;
    payload.baseUrl = config.baseUrl;
  }
  if (config.model) {
    payload.model = config.model;
  }
  if (config.accountId) {
    payload.account_id = config.accountId;
    payload.accountId = config.accountId;
  }
  if (config.workspaceId) {
    payload.workspace_id = config.workspaceId;
    payload.workspaceId = config.workspaceId;
  }
  if (config.region) {
    payload.region = config.region;
  }
  if (config.protocol) {
    payload.protocol = config.protocol;
  }
  return json<CheckNormalizedResponse>(
    await api("/api/account/keys/judge/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
}

async function checkEmbeddingConfig(
  config: LocalEmbeddingConfig,
): Promise<CheckNormalizedResponse> {
  const payload: Record<string, unknown> = {
    provider: config.provider,
    api_key: config.apiKey,
    apiKey: config.apiKey,
    model: config.model,
  };
  if (config.baseUrl) {
    payload.base_url = config.baseUrl;
    payload.baseUrl = config.baseUrl;
  }
  if (config.dimensions !== undefined) {
    payload.dimensions = config.dimensions;
  }
  return json<CheckNormalizedResponse>(
    await api("/api/account/keys/embedding/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
}

async function checkRerankConfig(
  config: LocalRerankConfig,
  embeddingApiKey?: string,
): Promise<CheckNormalizedResponse> {
  const payload: Record<string, unknown> = {
    provider: config.provider,
    model: config.model,
  };
  if (config.baseUrl) {
    payload.base_url = config.baseUrl;
    payload.baseUrl = config.baseUrl;
  }
  if (config.reuseEmbeddingKey) {
    payload.reuse_embedding_key = true;
    payload.reuseEmbeddingKey = true;
    if (embeddingApiKey) {
      payload.embedding_api_key = embeddingApiKey;
      payload.embeddingApiKey = embeddingApiKey;
    }
  } else if (config.apiKey) {
    payload.api_key = config.apiKey;
    payload.apiKey = config.apiKey;
  }
  return json<CheckNormalizedResponse>(
    await api("/api/account/keys/rerank/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
}

/**
 * 纯本地模式专用的「本地增强服务（可选）」配置节：
 * 视觉与折叠交互完全沿用原版 `OwnKeysSettings`，切到自托管远程模式时完全隐藏。
 */
export function LocalEnhancementKeysSection() {
  const inWebView = isNativeWebView();
  const [isLocalMode, setIsLocalMode] = useState(!inWebView);
  const [kept, setKept] = useState<LocalEnhancementKeys>(() => readLocalEnhancementKeys());
  const [canKeep] = useState(() => canKeepOwnKeys());

  useEffect(() => {
    if (!inWebView) {
      setIsLocalMode(true);
      return;
    }
    let active = true;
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
    };
  }, [inWebView]);

  if (!isLocalMode) return null;

  const commit = async (next: LocalEnhancementKeys) => {
    setKept(next);
    await pushEnhancementKeysToBackend(next);
  };

  return (
    <SettingsSection
      title="本地增强服务（可选）"
      description="不填不影响正常对话。填入后将在本机开启原版好感判断、记忆语义检索与重排，并同步显示在右上角「服务状态」中。"
    >
      <div className="flex flex-col gap-4">
        <JudgeKeyForm
          current={kept.judge}
          disabled={!canKeep}
          onSaved={(judge) => commit(saveLocalEnhancementKey("judge", judge))}
          onDelete={() => {
            void commit(removeLocalEnhancementKey("judge"));
          }}
        />
        <Separator />
        <EmbeddingKeyForm
          current={kept.embedding}
          disabled={!canKeep}
          onSaved={(embedding) => commit(saveLocalEnhancementKey("embedding", embedding))}
          onDelete={() => {
            void commit(removeLocalEnhancementKey("embedding"));
          }}
        />
        <Separator />
        <RerankKeyForm
          current={kept.rerank}
          embedding={kept.embedding}
          disabled={!canKeep}
          onSaved={(rerank) => commit(saveLocalEnhancementKey("rerank", rerank))}
          onDelete={() => {
            void commit(removeLocalEnhancementKey("rerank"));
          }}
        />
      </div>
    </SettingsSection>
  );
}

/** 与原版 `OwnKeysSettings` 中 `ServiceKey` 保持 1:1 结构的折叠配置行。 */
function EnhancementServiceKey({
  title,
  hint,
  summary,
  isSet,
  editing,
  disabled,
  onEdit,
  onDelete,
  children,
}: {
  title: string;
  hint?: string;
  summary: string[];
  isSet: boolean;
  editing: boolean;
  disabled: boolean;
  onEdit: () => void;
  onDelete: () => void;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h3 className="text-row-name">{title}</h3>
        {hint && <p className="text-body text-muted-foreground">{hint}</p>}
      </div>
      {!editing && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            {summary.map((line) => (
              <p
                key={line}
                className={cn("text-body break-words", !isSet && "text-muted-foreground")}
              >
                {line}
              </p>
            ))}
          </div>
          <div className="flex gap-1">
            <Button variant="ghost" size="sm" disabled={disabled} onClick={onEdit}>
              {isSet ? ownKeysCopy.edit : ownKeysCopy.fill}
            </Button>
            {isSet && (
              <Button
                variant="ghost"
                size="sm"
                aria-label={`清除${title}`}
                onClick={onDelete}
              >
                清除
              </Button>
            )}
          </div>
        </div>
      )}
      {editing && !disabled && children}
    </div>
  );
}

function FormButtons({
  busy,
  canSubmit,
  onCancel,
}: {
  busy: boolean;
  canSubmit: boolean;
  onCancel: () => void;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      <Button type="submit" disabled={!canSubmit || busy}>
        {busy && <Spinner data-icon="inline-start" />}
        {busy ? ownKeysCopy.saving : ownKeysCopy.save}
      </Button>
      <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
        {copy.common.cancel}
      </Button>
    </div>
  );
}

function defaultJudgeFields(provider: JudgeProvider): {
  baseUrl: string;
  model: string;
  accountId: string;
  workspaceId: string;
  region: JudgeBailianRegion;
  protocol: JudgeOpenAiProtocol;
} {
  switch (provider) {
    case "jev":
      return {
        baseUrl: DEFAULT_JEV_BASE_URL,
        model: DEFAULT_JEV_MODEL,
        accountId: "",
        workspaceId: "",
        region: DEFAULT_BAILIAN_REGION,
        protocol: "chat-completions",
      };
    case "cloudflare":
      return {
        baseUrl: "",
        model: DEFAULT_CLOUDFLARE_MODEL,
        accountId: "",
        workspaceId: "",
        region: DEFAULT_BAILIAN_REGION,
        protocol: "chat-completions",
      };
    case "bailian":
      return {
        baseUrl: "",
        model: DEFAULT_BAILIAN_MODEL,
        accountId: "",
        workspaceId: "",
        region: DEFAULT_BAILIAN_REGION,
        protocol: "chat-completions",
      };
    case "gemini":
      return {
        baseUrl: "",
        model: DEFAULT_GEMINI_JUDGE_MODEL,
        accountId: "",
        workspaceId: "",
        region: DEFAULT_BAILIAN_REGION,
        protocol: "chat-completions",
      };
    case "openai-compat":
      return {
        baseUrl: "",
        model: "",
        accountId: "",
        workspaceId: "",
        region: DEFAULT_BAILIAN_REGION,
        protocol: "chat-completions",
      };
  }
}

function judgeSummary(current: LocalJudgeConfig | undefined): string[] {
  if (!current) return [ownKeysCopy.imageNotSet];
  const lines: string[] = [JUDGE_PROVIDER_LABELS[current.provider]];
  switch (current.provider) {
    case "jev": {
      const model = current.model || DEFAULT_JEV_MODEL;
      lines.push(current.baseUrl ? ownKeysCopy.llmCurrent(model, current.baseUrl) : model);
      break;
    }
    case "cloudflare": {
      const model = current.model || DEFAULT_CLOUDFLARE_MODEL;
      lines.push(current.accountId ? `${model} · 账号 ${current.accountId}` : model);
      break;
    }
    case "bailian": {
      const model = current.model || DEFAULT_BAILIAN_MODEL;
      const region = BAILIAN_REGION_LABELS[current.region ?? DEFAULT_BAILIAN_REGION];
      const parts = [model, region];
      if (current.workspaceId) parts.push(`空间 ${current.workspaceId}`);
      lines.push(parts.join(" · "));
      break;
    }
    case "gemini": {
      const model = current.model || DEFAULT_GEMINI_JUDGE_MODEL;
      lines.push(current.baseUrl ? ownKeysCopy.llmCurrent(model, current.baseUrl) : model);
      break;
    }
    case "openai-compat": {
      const proto = JUDGE_PROTOCOL_LABELS[current.protocol ?? "chat-completions"];
      const model = current.model ?? "";
      const detail =
        model && current.baseUrl
          ? ownKeysCopy.llmCurrent(model, current.baseUrl)
          : model || current.baseUrl || "";
      if (detail) lines.push(`${proto} · ${detail}`);
      else lines.push(proto);
      break;
    }
  }
  lines.push(ownKeysCopy.last4(last4(current.apiKey)));
  return lines;
}

function JudgeKeyForm({
  current,
  disabled,
  onSaved,
  onDelete,
}: {
  current: LocalJudgeConfig | undefined;
  disabled: boolean;
  onSaved: (config: LocalJudgeConfig) => Promise<void>;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [provider, setProvider] = useState<JudgeProvider>("jev");
  const [baseUrl, setBaseUrl] = useState(DEFAULT_JEV_BASE_URL);
  const [model, setModel] = useState(DEFAULT_JEV_MODEL);
  const [accountId, setAccountId] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [region, setRegion] = useState<JudgeBailianRegion>(DEFAULT_BAILIAN_REGION);
  const [protocol, setProtocol] = useState<JudgeOpenAiProtocol>("chat-completions");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const id = useId();

  function loadForProvider(nextProvider: JudgeProvider) {
    const defaults = defaultJudgeFields(nextProvider);
    if (current && current.provider === nextProvider) {
      setBaseUrl(current.baseUrl ?? defaults.baseUrl);
      setModel(current.model ?? defaults.model);
      setAccountId(current.accountId ?? "");
      setWorkspaceId(current.workspaceId ?? "");
      setRegion(current.region ?? defaults.region);
      setProtocol(current.protocol ?? defaults.protocol);
    } else {
      setBaseUrl(defaults.baseUrl);
      setModel(defaults.model);
      setAccountId(defaults.accountId);
      setWorkspaceId(defaults.workspaceId);
      setRegion(defaults.region);
      setProtocol(defaults.protocol);
    }
    setApiKey("");
    setFailure(null);
  }

  function openEdit() {
    const initialProvider = current?.provider ?? "jev";
    setProvider(initialProvider);
    loadForProvider(initialProvider);
    setEditing(true);
  }

  const keepsKey = !!current && current.provider === provider;
  const keyToTry = apiKey.trim() || (keepsKey ? current.apiKey : "");

  const toTry: LocalJudgeConfig | null = (() => {
    if (!keyToTry) return null;
    const trimmedBaseUrl = baseUrl.trim();
    const trimmedModel = model.trim();
    switch (provider) {
      case "jev":
        if (!trimmedModel) return null;
        return {
          provider,
          apiKey: keyToTry,
          baseUrl: trimmedBaseUrl || DEFAULT_JEV_BASE_URL,
          model: trimmedModel,
        };
      case "cloudflare":
        if (!accountId.trim() || !trimmedModel) return null;
        return {
          provider,
          apiKey: keyToTry,
          accountId: accountId.trim(),
          model: trimmedModel,
        };
      case "bailian":
        if (!workspaceId.trim() || !trimmedModel) return null;
        return {
          provider,
          apiKey: keyToTry,
          workspaceId: workspaceId.trim(),
          region,
          model: trimmedModel,
        };
      case "gemini":
        if (!trimmedModel) return null;
        return {
          provider,
          apiKey: keyToTry,
          model: trimmedModel,
          ...(trimmedBaseUrl ? { baseUrl: trimmedBaseUrl } : {}),
        };
      case "openai-compat":
        if (!trimmedBaseUrl || !trimmedModel) return null;
        return {
          provider,
          apiKey: keyToTry,
          protocol,
          baseUrl: trimmedBaseUrl,
          model: trimmedModel,
        };
    }
  })();

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!toTry) return;
    setBusy(true);
    setFailure(null);
    try {
      const checked = await checkJudgeConfig(toTry);
      const normalizedBaseUrl = checked?.base_url ?? checked?.baseUrl;
      const saved: LocalJudgeConfig = {
        ...toTry,
        ...(normalizedBaseUrl ? { baseUrl: normalizedBaseUrl } : {}),
        ...(checked?.model ? { model: checked.model } : {}),
        ...(checked?.region && toTry.provider === "bailian" ? { region: checked.region } : {}),
      };
      await onSaved(saved);
      setApiKey("");
      setEditing(false);
    } catch (err) {
      setFailure(toSectionFailure(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <EnhancementServiceKey
      title="判断模型（Judge）"
      hint="负责判断每轮好感变化、是否回忆记忆及越界拦截，推荐使用低延迟小模型。"
      summary={judgeSummary(current)}
      isSet={!!current}
      editing={editing}
      disabled={disabled}
      onEdit={openEdit}
      onDelete={onDelete}
    >
      <form onSubmit={submit}>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor={`${id}-provider`}>服务商</FieldLabel>
            <Select
              items={JUDGE_PROVIDER_OPTIONS}
              value={provider}
              onValueChange={(next) => {
                if (!next) return;
                const picked = next as JudgeProvider;
                setProvider(picked);
                loadForProvider(picked);
              }}
            >
              <SelectTrigger id={`${id}-provider`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {JUDGE_PROVIDER_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          {provider === "openai-compat" && (
            <Field>
              <FieldLabel htmlFor={`${id}-protocol`}>{ownKeysCopy.protocol}</FieldLabel>
              <Select
                items={JUDGE_PROTOCOL_OPTIONS}
                value={protocol}
                onValueChange={(next) => next && setProtocol(next as JudgeOpenAiProtocol)}
              >
                <SelectTrigger id={`${id}-protocol`} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {JUDGE_PROTOCOL_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          )}

          {provider === "cloudflare" && (
            <Field>
              <FieldLabel htmlFor={`${id}-account-id`}>Cloudflare 账号 ID</FieldLabel>
              <Input
                id={`${id}-account-id`}
                value={accountId}
                onChange={(event) => setAccountId(event.target.value)}
                autoComplete="off"
              />
            </Field>
          )}

          {provider === "bailian" && (
            <>
              <Field>
                <FieldLabel htmlFor={`${id}-workspace-id`}>百炼业务空间 ID</FieldLabel>
                <Input
                  id={`${id}-workspace-id`}
                  value={workspaceId}
                  onChange={(event) => setWorkspaceId(event.target.value)}
                  autoComplete="off"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={`${id}-region`}>地域</FieldLabel>
                <Select
                  items={BAILIAN_REGION_OPTIONS}
                  value={region}
                  onValueChange={(next) => next && setRegion(next as JudgeBailianRegion)}
                >
                  <SelectTrigger id={`${id}-region`} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {BAILIAN_REGION_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </>
          )}

          {(provider === "jev" || provider === "openai-compat" || provider === "gemini") && (
            <Field>
              <FieldLabel htmlFor={`${id}-base-url`}>
                {provider === "gemini" ? `${ownKeysCopy.baseUrl}（可选）` : ownKeysCopy.baseUrl}
              </FieldLabel>
              <Input
                id={`${id}-base-url`}
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
                placeholder={
                  provider === "jev"
                    ? DEFAULT_JEV_BASE_URL
                    : provider === "gemini"
                      ? "留空使用官方地址"
                      : "https://api.openai.com/v1"
                }
                autoComplete="off"
              />
            </Field>
          )}

          {provider === "cloudflare" ? (
            <Field>
              <FieldLabel htmlFor={`${id}-model`}>{ownKeysCopy.model}</FieldLabel>
              <Select
                items={CLOUDFLARE_MODEL_OPTIONS}
                value={model}
                onValueChange={(next) => next && setModel(next)}
              >
                <SelectTrigger id={`${id}-model`} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CLOUDFLARE_MODEL_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          ) : provider === "gemini" ? (
            <ModelChoiceField
              key={`judge-gemini-${current?.model ?? ""}`}
              id={`${id}-model`}
              label={ownKeysCopy.model}
              options={GEMINI_JUDGE_MODEL_OPTIONS}
              customLabel={copy.admin.config.customModel}
              value={model}
              onChange={setModel}
              error={null}
            />
          ) : (
            <Field>
              <FieldLabel htmlFor={`${id}-model`}>{ownKeysCopy.model}</FieldLabel>
              <Input
                id={`${id}-model`}
                value={model}
                onChange={(event) => setModel(event.target.value)}
                placeholder={
                  provider === "jev"
                    ? DEFAULT_JEV_MODEL
                    : provider === "bailian"
                      ? DEFAULT_BAILIAN_MODEL
                      : "gpt-4.1-mini"
                }
                autoComplete="off"
              />
            </Field>
          )}

          <Field>
            <FieldLabel htmlFor={`${id}-key`}>
              {provider === "cloudflare" ? "API Token" : ownKeysCopy.apiKey}
            </FieldLabel>
            <Input
              id={`${id}-key`}
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              autoComplete="off"
            />
            {keepsKey && <FieldDescription>{ownKeysCopy.keepApiKey}</FieldDescription>}
          </Field>

          {failure && <FailureNotice failure={failure} />}
          <FormButtons busy={busy} canSubmit={!!toTry} onCancel={() => setEditing(false)} />
        </FieldGroup>
      </form>
    </EnhancementServiceKey>
  );
}

function defaultEmbeddingFields(provider: EmbeddingProvider): {
  baseUrl: string;
  model: string;
  dimensions: string;
} {
  switch (provider) {
    case "siliconflow":
      return {
        baseUrl: DEFAULT_SILICONFLOW_BASE_URL,
        model: DEFAULT_SILICONFLOW_EMBEDDING_MODEL,
        dimensions: "",
      };
    case "gemini":
      return {
        baseUrl: "",
        model: DEFAULT_GEMINI_EMBEDDING_MODEL,
        dimensions: String(DEFAULT_GEMINI_EMBEDDING_DIMENSIONS),
      };
    case "openai-compat":
      return {
        baseUrl: "",
        model: "",
        dimensions: "",
      };
  }
}

function embeddingSummary(current: LocalEmbeddingConfig | undefined): string[] {
  if (!current) return [ownKeysCopy.imageNotSet];
  const lines: string[] = [EMBEDDING_PROVIDER_LABELS[current.provider]];
  if (current.baseUrl) {
    lines.push(ownKeysCopy.llmCurrent(current.model, current.baseUrl));
  } else if (current.dimensions) {
    lines.push(`${current.model} · ${current.dimensions} 维`);
  } else {
    lines.push(current.model);
  }
  lines.push(ownKeysCopy.last4(last4(current.apiKey)));
  return lines;
}

function EmbeddingKeyForm({
  current,
  disabled,
  onSaved,
  onDelete,
}: {
  current: LocalEmbeddingConfig | undefined;
  disabled: boolean;
  onSaved: (config: LocalEmbeddingConfig) => Promise<void>;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [provider, setProvider] = useState<EmbeddingProvider>("siliconflow");
  const [baseUrl, setBaseUrl] = useState(DEFAULT_SILICONFLOW_BASE_URL);
  const [model, setModel] = useState(DEFAULT_SILICONFLOW_EMBEDDING_MODEL);
  const [dimensions, setDimensions] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const id = useId();

  function loadForProvider(nextProvider: EmbeddingProvider) {
    const defaults = defaultEmbeddingFields(nextProvider);
    if (current && current.provider === nextProvider) {
      setBaseUrl(current.baseUrl ?? defaults.baseUrl);
      setModel(current.model ?? defaults.model);
      setDimensions(
        current.dimensions !== undefined ? String(current.dimensions) : defaults.dimensions,
      );
    } else {
      setBaseUrl(defaults.baseUrl);
      setModel(defaults.model);
      setDimensions(defaults.dimensions);
    }
    setApiKey("");
    setFailure(null);
  }

  function openEdit() {
    const initialProvider = current?.provider ?? "siliconflow";
    setProvider(initialProvider);
    loadForProvider(initialProvider);
    setEditing(true);
  }

  const keepsKey = !!current && current.provider === provider;
  const keyToTry = apiKey.trim() || (keepsKey ? current.apiKey : "");

  const parsedDimensions = (() => {
    const trimmed = dimensions.trim();
    if (!trimmed) {
      return provider === "gemini" ? DEFAULT_GEMINI_EMBEDDING_DIMENSIONS : undefined;
    }
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    return Number(trimmed);
  })();

  const toTry: LocalEmbeddingConfig | null = (() => {
    const trimmedModel = model.trim();
    const trimmedBaseUrl = baseUrl.trim();
    if (!keyToTry || !trimmedModel || parsedDimensions === null) return null;
    if (provider === "openai-compat" && !trimmedBaseUrl) return null;
    return {
      provider,
      apiKey: keyToTry,
      model: trimmedModel,
      ...(provider === "siliconflow"
        ? { baseUrl: trimmedBaseUrl || DEFAULT_SILICONFLOW_BASE_URL }
        : trimmedBaseUrl
          ? { baseUrl: trimmedBaseUrl }
          : {}),
      ...(parsedDimensions !== undefined ? { dimensions: parsedDimensions } : {}),
    };
  })();

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!toTry) return;
    setBusy(true);
    setFailure(null);
    try {
      const checked = await checkEmbeddingConfig(toTry);
      const normalizedBaseUrl = checked?.base_url ?? checked?.baseUrl;
      const saved: LocalEmbeddingConfig = {
        ...toTry,
        ...(normalizedBaseUrl ? { baseUrl: normalizedBaseUrl } : {}),
        ...(checked?.model ? { model: checked.model } : {}),
      };
      await onSaved(saved);
      setApiKey("");
      setEditing(false);
    } catch (err) {
      setFailure(toSectionFailure(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <EnhancementServiceKey
      title="检索（Embedding）"
      hint="用于将你的长期记忆向量化并语义召回，需配合下方「重排」一起开启记忆注入。"
      summary={embeddingSummary(current)}
      isSet={!!current}
      editing={editing}
      disabled={disabled}
      onEdit={openEdit}
      onDelete={onDelete}
    >
      <form onSubmit={submit}>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor={`${id}-provider`}>服务商</FieldLabel>
            <Select
              items={EMBEDDING_PROVIDER_OPTIONS}
              value={provider}
              onValueChange={(next) => {
                if (!next) return;
                const picked = next as EmbeddingProvider;
                setProvider(picked);
                loadForProvider(picked);
              }}
            >
              <SelectTrigger id={`${id}-provider`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {EMBEDDING_PROVIDER_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          {provider !== "gemini" && (
            <Field>
              <FieldLabel htmlFor={`${id}-base-url`}>{ownKeysCopy.baseUrl}</FieldLabel>
              <Input
                id={`${id}-base-url`}
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
                placeholder={
                  provider === "siliconflow"
                    ? DEFAULT_SILICONFLOW_BASE_URL
                    : "https://api.openai.com/v1"
                }
                autoComplete="off"
              />
            </Field>
          )}

          <Field>
            <FieldLabel htmlFor={`${id}-model`}>{ownKeysCopy.model}</FieldLabel>
            <Input
              id={`${id}-model`}
              value={model}
              onChange={(event) => setModel(event.target.value)}
              placeholder={
                provider === "siliconflow"
                  ? DEFAULT_SILICONFLOW_EMBEDDING_MODEL
                  : provider === "gemini"
                    ? DEFAULT_GEMINI_EMBEDDING_MODEL
                    : "text-embedding-3-small"
              }
              autoComplete="off"
            />
          </Field>

          {provider === "gemini" && (
            <Field data-invalid={parsedDimensions === null ? true : undefined}>
              <FieldLabel htmlFor={`${id}-dimensions`}>向量维度</FieldLabel>
              <Input
                id={`${id}-dimensions`}
                inputMode="numeric"
                value={dimensions}
                onChange={(event) => setDimensions(event.target.value)}
                placeholder={String(DEFAULT_GEMINI_EMBEDDING_DIMENSIONS)}
                aria-invalid={parsedDimensions === null ? true : undefined}
                autoComplete="off"
              />
              {parsedDimensions === null ? (
                <FieldError>
                  向量维度需要是正整数，留空默认 {DEFAULT_GEMINI_EMBEDDING_DIMENSIONS}。
                </FieldError>
              ) : (
                <FieldDescription>
                  默认 {DEFAULT_GEMINI_EMBEDDING_DIMENSIONS}，填写正整数。
                </FieldDescription>
              )}
            </Field>
          )}

          <Field>
            <FieldLabel htmlFor={`${id}-key`}>{ownKeysCopy.apiKey}</FieldLabel>
            <Input
              id={`${id}-key`}
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              autoComplete="off"
            />
            {keepsKey && <FieldDescription>{ownKeysCopy.keepApiKey}</FieldDescription>}
          </Field>

          {failure && <FailureNotice failure={failure} />}
          <FormButtons busy={busy} canSubmit={!!toTry} onCancel={() => setEditing(false)} />
        </FieldGroup>
      </form>
    </EnhancementServiceKey>
  );
}

function defaultRerankFields(provider: RerankProvider): {
  baseUrl: string;
  model: string;
} {
  switch (provider) {
    case "siliconflow":
      return {
        baseUrl: DEFAULT_SILICONFLOW_BASE_URL,
        model: DEFAULT_SILICONFLOW_RERANK_MODEL,
      };
    case "openai-compat":
      return {
        baseUrl: "",
        model: "",
      };
  }
}

function rerankSummary(
  current: LocalRerankConfig | undefined,
  embedding: LocalEmbeddingConfig | undefined,
): string[] {
  if (!current) return [ownKeysCopy.imageNotSet];
  const lines: string[] = [RERANK_PROVIDER_LABELS[current.provider]];
  lines.push(
    current.baseUrl ? ownKeysCopy.llmCurrent(current.model, current.baseUrl) : current.model,
  );
  if (current.reuseEmbeddingKey && !current.apiKey) {
    if (embedding?.provider === "siliconflow" && embedding.apiKey) {
      lines.push(`复用硅基流动检索密钥（${ownKeysCopy.last4(last4(embedding.apiKey))}）`);
    } else {
      lines.push("复用硅基流动检索密钥（未配置硅基流动检索）");
    }
  } else if (current.apiKey) {
    lines.push(ownKeysCopy.last4(last4(current.apiKey)));
  }
  return lines;
}

function RerankKeyForm({
  current,
  embedding,
  disabled,
  onSaved,
  onDelete,
}: {
  current: LocalRerankConfig | undefined;
  embedding: LocalEmbeddingConfig | undefined;
  disabled: boolean;
  onSaved: (config: LocalRerankConfig) => Promise<void>;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [provider, setProvider] = useState<RerankProvider>("siliconflow");
  const [baseUrl, setBaseUrl] = useState(DEFAULT_SILICONFLOW_BASE_URL);
  const [model, setModel] = useState(DEFAULT_SILICONFLOW_RERANK_MODEL);
  const [reuseEmbeddingKey, setReuseEmbeddingKey] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const id = useId();

  const siliconflowEmbeddingKey =
    embedding?.provider === "siliconflow" && embedding.apiKey ? embedding.apiKey : undefined;
  const canReuseEmbeddingKey = provider === "siliconflow" && !!siliconflowEmbeddingKey;

  function loadForProvider(nextProvider: RerankProvider) {
    const defaults = defaultRerankFields(nextProvider);
    const hasSfEmbedding =
      nextProvider === "siliconflow" &&
      embedding?.provider === "siliconflow" &&
      !!embedding.apiKey;
    if (current && current.provider === nextProvider) {
      setBaseUrl(current.baseUrl ?? defaults.baseUrl);
      setModel(current.model ?? defaults.model);
      setReuseEmbeddingKey(Boolean(current.reuseEmbeddingKey && hasSfEmbedding));
    } else {
      setBaseUrl(defaults.baseUrl);
      setModel(defaults.model);
      setReuseEmbeddingKey(hasSfEmbedding);
    }
    setApiKey("");
    setFailure(null);
  }

  function openEdit() {
    const initialProvider = current?.provider ?? "siliconflow";
    setProvider(initialProvider);
    loadForProvider(initialProvider);
    setEditing(true);
  }

  const effectiveReuse = canReuseEmbeddingKey && reuseEmbeddingKey;
  const keepsKey = !!current && current.provider === provider && !!current.apiKey;
  const keyToTry = effectiveReuse
    ? undefined
    : apiKey.trim() || (keepsKey ? current?.apiKey : undefined);

  const toTry: LocalRerankConfig | null = (() => {
    const trimmedModel = model.trim();
    const trimmedBaseUrl = baseUrl.trim();
    if (!trimmedModel) return null;
    if (provider === "openai-compat" && !trimmedBaseUrl) return null;
    if (effectiveReuse) {
      return {
        provider: "siliconflow",
        baseUrl: trimmedBaseUrl || DEFAULT_SILICONFLOW_BASE_URL,
        model: trimmedModel,
        reuseEmbeddingKey: true,
      };
    }
    if (!keyToTry) return null;
    return {
      provider,
      apiKey: keyToTry,
      ...(provider === "siliconflow"
        ? { baseUrl: trimmedBaseUrl || DEFAULT_SILICONFLOW_BASE_URL }
        : { baseUrl: trimmedBaseUrl }),
      model: trimmedModel,
      reuseEmbeddingKey: false,
    };
  })();

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!toTry) return;
    setBusy(true);
    setFailure(null);
    try {
      const checked = await checkRerankConfig(
        toTry,
        effectiveReuse ? siliconflowEmbeddingKey : undefined,
      );
      const normalizedBaseUrl = checked?.base_url ?? checked?.baseUrl;
      const saved: LocalRerankConfig = {
        ...toTry,
        ...(normalizedBaseUrl ? { baseUrl: normalizedBaseUrl } : {}),
        ...(checked?.model ? { model: checked.model } : {}),
      };
      await onSaved(saved);
      setApiKey("");
      setEditing(false);
    } catch (err) {
      setFailure(toSectionFailure(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <EnhancementServiceKey
      title="重排（Rerank）"
      hint="对候选记忆按相关性精排并过滤无关内容，防止幻觉。推荐与硅基流动检索共用同一把密钥。"
      summary={rerankSummary(current, embedding)}
      isSet={!!current}
      editing={editing}
      disabled={disabled}
      onEdit={openEdit}
      onDelete={onDelete}
    >
      <form onSubmit={submit}>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor={`${id}-provider`}>服务商</FieldLabel>
            <Select
              items={RERANK_PROVIDER_OPTIONS}
              value={provider}
              onValueChange={(next) => {
                if (!next) return;
                const picked = next as RerankProvider;
                setProvider(picked);
                loadForProvider(picked);
              }}
            >
              <SelectTrigger id={`${id}-provider`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RERANK_PROVIDER_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <Field>
            <FieldLabel htmlFor={`${id}-base-url`}>{ownKeysCopy.baseUrl}</FieldLabel>
            <Input
              id={`${id}-base-url`}
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder={
                provider === "siliconflow"
                  ? DEFAULT_SILICONFLOW_BASE_URL
                  : "https://api.example.com/v1"
              }
              autoComplete="off"
            />
          </Field>

          {provider === "siliconflow" ? (
            <ModelChoiceField
              key={`rerank-sf-${current?.model ?? ""}`}
              id={`${id}-model`}
              label={ownKeysCopy.model}
              options={SILICONFLOW_RERANK_MODEL_OPTIONS}
              customLabel={copy.admin.config.customModel}
              value={model}
              onChange={setModel}
              error={null}
            />
          ) : (
            <Field>
              <FieldLabel htmlFor={`${id}-model`}>{ownKeysCopy.model}</FieldLabel>
              <Input
                id={`${id}-model`}
                value={model}
                onChange={(event) => setModel(event.target.value)}
                autoComplete="off"
              />
            </Field>
          )}

          {canReuseEmbeddingKey && siliconflowEmbeddingKey && (
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor={`${id}-reuse`}>复用硅基流动检索密钥</FieldLabel>
                <FieldDescription>
                  沿用上方「检索」已保存的硅基流动密钥（
                  {ownKeysCopy.last4(last4(siliconflowEmbeddingKey))}），无需重复填写。
                </FieldDescription>
              </FieldContent>
              <Switch
                id={`${id}-reuse`}
                checked={reuseEmbeddingKey}
                disabled={busy}
                onCheckedChange={(checked) => {
                  setReuseEmbeddingKey(checked);
                  setFailure(null);
                }}
              />
            </Field>
          )}

          {!effectiveReuse && (
            <Field>
              <FieldLabel htmlFor={`${id}-key`}>{ownKeysCopy.apiKey}</FieldLabel>
              <Input
                id={`${id}-key`}
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                autoComplete="off"
              />
              {keepsKey && <FieldDescription>{ownKeysCopy.keepApiKey}</FieldDescription>}
            </Field>
          )}

          {failure && <FailureNotice failure={failure} />}
          <FormButtons busy={busy} canSubmit={!!toTry} onCancel={() => setEditing(false)} />
        </FieldGroup>
      </form>
    </EnhancementServiceKey>
  );
}
