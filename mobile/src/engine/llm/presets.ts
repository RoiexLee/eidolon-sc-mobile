// Built-in LLM provider presets and base URL normalization/validation for local direct mode.

import type { LlmProviderPreset } from "@mobile/engine/llm/types";
import { isAllowedCleartextHost } from "@mobile/runtime/serverOrigin";

export const LLM_PROVIDER_PRESETS: readonly LlmProviderPreset[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    protocol: "openai",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    models: [
      { id: "deepseek-chat", label: "DeepSeek Chat", recommended: true },
      { id: "deepseek-reasoner", label: "DeepSeek Reasoner" },
    ],
    placeholderKey: "sk-...",
    note: "性价比高，中文与角色扮演表现稳定",
  },
  {
    id: "openai",
    name: "OpenAI",
    protocol: "openai",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
    models: [
      { id: "gpt-4.1", label: "GPT-4.1", recommended: true },
      { id: "gpt-4.1-mini", label: "GPT-4.1 mini" },
      { id: "gpt-5-mini", label: "GPT-5 mini" },
      { id: "gpt-4o", label: "GPT-4o" },
    ],
    placeholderKey: "sk-proj-...",
  },
  {
    id: "anthropic",
    name: "Anthropic Claude",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-4-5",
    models: [
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", recommended: true },
      { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
      { id: "claude-opus-4-1", label: "Claude Opus 4.1" },
    ],
    placeholderKey: "sk-ant-...",
    note: "支持原生 Prompt Caching，长对话更省费",
  },
  {
    id: "gemini",
    name: "Google Gemini",
    protocol: "openai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-2.5-flash",
    models: [
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", recommended: true },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
    ],
    placeholderKey: "AIza...",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    protocol: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-sonnet-4.5",
    models: [
      { id: "anthropic/claude-sonnet-4.5", label: "Claude Sonnet 4.5", recommended: true },
      { id: "deepseek/deepseek-chat-v3-0324", label: "DeepSeek V3 0324" },
      { id: "google/gemini-2.5-flash", label: "Gemini 2.5 Flash" },
    ],
    placeholderKey: "sk-or-v1-...",
    note: "一站聚合多家主流模型",
  },
  {
    id: "siliconflow",
    name: "硅基流动 SiliconFlow",
    protocol: "openai",
    baseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "deepseek-ai/DeepSeek-V3",
    models: [
      { id: "deepseek-ai/DeepSeek-V3", label: "DeepSeek-V3", recommended: true },
      { id: "Qwen/Qwen3-235B-A22B", label: "Qwen3 235B A22B" },
    ],
    placeholderKey: "sk-...",
    note: "国内直连访问稳定",
  },
  {
    id: "dashscope",
    name: "阿里云百炼 DashScope",
    protocol: "openai",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-plus",
    models: [
      { id: "qwen-plus", label: "Qwen Plus", recommended: true },
      { id: "qwen-max", label: "Qwen Max" },
      { id: "qwen-turbo", label: "Qwen Turbo" },
    ],
    placeholderKey: "sk-...",
    note: "国内直连，OpenAI 兼容模式",
  },
  {
    id: "custom",
    name: "自定义 OpenAI 兼容",
    protocol: "openai",
    baseUrl: "",
    defaultModel: "",
    models: [],
    placeholderKey: "sk-...",
    note: "支持任意兼容 OpenAI Chat Completions 的中转站或本地 Ollama / vLLM",
  },
];

export function findProviderPreset(id: string): LlmProviderPreset | undefined {
  return LLM_PROVIDER_PRESETS.find((preset) => preset.id === id);
}

export function findProviderPresetByBaseUrl(baseUrl: string): LlmProviderPreset | undefined {
  const normalized = baseUrl.trim().replace(/\/+$/, "").toLowerCase();
  if (!normalized) return undefined;
  return LLM_PROVIDER_PRESETS.find(
    (preset) =>
      preset.baseUrl.length > 0 &&
      preset.baseUrl.trim().replace(/\/+$/, "").toLowerCase() === normalized,
  );
}

export type BaseUrlCheckResult =
  | { ok: true; url: string }
  | { ok: false; reason: string };

/**
 * Validates and normalizes an LLM API base URL.
 * - Strips trailing slashes while preserving API path prefixes (e.g. `/v1`).
 * - Public endpoints must use HTTPS; cleartext HTTP is only allowed for loopback,
 *   private LAN subnets, link-local, or Tailscale CGNAT (`100.64.0.0/10`).
 */
export function normalizeLlmBaseUrl(raw: string): BaseUrlCheckResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: "请填写模型接口地址" };
  }
  if (/^(javascript|data|file|mailto|tel|blob|about):/i.test(trimmed)) {
    return { ok: false, reason: "仅支持 http:// 或 https:// 接口地址" };
  }

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { ok: false, reason: "接口地址格式无效" };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: "仅支持 http:// 或 https:// 接口地址" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "接口地址中不能包含用户名或密码" };
  }
  if (parsed.protocol === "http:" && !isAllowedCleartextHost(parsed.hostname)) {
    return {
      ok: false,
      reason: "公网接口必须使用 HTTPS（仅本机、局域网或 Tailscale 地址允许 HTTP）",
    };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return { ok: true, url: `${parsed.origin}${cleanPath}` };
}
