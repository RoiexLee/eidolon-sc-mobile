// Call segment emotion & nod judging ported 1:1 from `backend/src/eidolon/emotion.py`.
// Pure JS module with zero React Native native-module dependencies so both native `localCall.ts`
// and Node/browser preview `localApiMiddleware.ts` share the exact same implementation.

import type { Emotion, Nod } from "@/lib/standAnimations";
import {
  askJudge,
  getJudgeThresholds,
  JudgeError,
  type JudgeAnswers,
  type JudgeChoiceQuestion,
} from "@mobile/engine/enhancement/judge";
import type { LocalJudgeConfig } from "@mobile/engine/enhancement/types";
import type { ServiceStatusTracker } from "@mobile/engine/serviceStatus";

const EMOTION_JUDGE_TIMEOUT_MS = 5_000;

export type NodKind = Nod["kind"];

export interface SaidSegment {
  readonly ja: string;
  readonly zh: string;
}

export interface EmotionDecision {
  readonly emotion: Emotion;
  readonly nod: NodKind | null;
}

const EMOTION_OPTIONS: Readonly<Record<string, readonly [Emotion, string]>> = {
  平静: ["calm", "普通地回应、打招呼、交代或确认事情，没有明显情绪"],
  开心: ["happy", "高兴、兴奋、感激、期待"],
  害羞: ["shy", "难为情、脸红、被夸或被说到心事时的不好意思"],
  惊讶: ["surprised", "吃惊、意外、慌张"],
  难过: ["sad", "伤心、失落、寂寞、担心、不甘心"],
  生气: ["angry", "不满、责怪、赌气、不能原谅"],
  思考: ["thinking", "在想、犹豫、斟酌措辞"],
};

const NOD_OPTIONS: Readonly<Record<string, readonly [NodKind | null, string]>> = {
  同意: ["yes", "肯定、答应、附和制作人的话，会点头"],
  否定: ["no", "否认、拒绝、不同意制作人的话，会摇头"],
  都不是: [null, "既不是同意也不是否定，例如陈述、提问、打招呼、说自己的事"],
};

const EMOTION_SCENE =
  "角色扮演的通话中，角色是《偶像大师 闪耀色彩》283 事务所的偶像（或事务员），正在和制作人通话。" +
  "`这一段台词` 是她此刻说出口的日语，方括号里的英文和 <whisper> 这类成对的标签是给配音的语气提示；" +
  "`这一段的中文字幕` 是这段台词的意思。";

export const CALL_EMOTION_QUESTION: JudgeChoiceQuestion = {
  type: "choice",
  instructions: `${EMOTION_SCENE}说这一段时，她脸上最主要的情绪是哪一种？`,
  criteria: Object.fromEntries(
    Object.entries(EMOTION_OPTIONS).map(([name, [, desc]]) => [name, desc]),
  ),
};

export const CALL_NOD_QUESTION: JudgeChoiceQuestion = {
  type: "choice",
  instructions: `${EMOTION_SCENE}说这一段时，她是在对制作人的话表示同意，表示否定，还是都不是？`,
  criteria: Object.fromEntries(
    Object.entries(NOD_OPTIONS).map(([name, [, desc]]) => [name, desc]),
  ),
};

function readChoiceProbabilities<T>(
  answers: JudgeAnswers,
  key: string,
  options: Readonly<Record<string, readonly [T, string]>>,
): Map<T, number> {
  const probs = answers?.[key]?.probabilities;
  if (!probs || typeof probs !== "object" || Array.isArray(probs)) {
    throw new JudgeError(`判断模型对 ${key} 的回答无法解析`);
  }
  const out = new Map<T, number>();
  for (const [label, rawProb] of Object.entries(probs)) {
    if (!Object.prototype.hasOwnProperty.call(options, label)) continue;
    const p = Number(rawProb);
    if (Number.isFinite(p)) {
      out.set(options[label][0], p);
    }
  }
  if (out.size === 0) {
    throw new JudgeError(`判断模型对 ${key} 的回答里没有任何选项`);
  }
  return out;
}

function likeliestOption<T>(
  probabilities: Map<T, number>,
  minProbability: number,
  otherwise: T,
): T {
  let bestKey: T = otherwise;
  let bestProb = -Infinity;
  for (const [key, prob] of probabilities.entries()) {
    if (prob > bestProb) {
      bestProb = prob;
      bestKey = key;
    }
  }
  return bestProb >= minProbability ? bestKey : otherwise;
}

/**
 * Decides the segment's emotion (7 canonical values) and nod (`"yes" | "no" | null`)
 * from raw judge answers, falling back to `"calm"` / `null` below `minProbability`
 * (matching `backend/src/eidolon/emotion.py:decide`).
 */
export function decideEmotionAndNod(
  answers: JudgeAnswers,
  minProbability: number,
): EmotionDecision {
  const emotions = readChoiceProbabilities(answers, "emotion", EMOTION_OPTIONS);
  const nods = readChoiceProbabilities(answers, "nod", NOD_OPTIONS);
  return {
    emotion: likeliestOption(emotions, minProbability, "calm"),
    nod: likeliestOption(nods, minProbability, null),
  };
}

/**
 * Runs one non-blocking emotion + nod judge call for a single completed call reply segment.
 * Returns `null` on timeout or any judge failure so voice playback is never disrupted.
 */
export async function judgeCallSegmentEmotion(
  judgeConfig: LocalJudgeConfig,
  input: {
    characterName: string;
    userSaid: string;
    before: readonly SaidSegment[];
    segment: SaidSegment;
  },
  opts?: {
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    timeoutMs?: number;
    statusTracker?: Pick<ServiceStatusTracker, "record">;
  },
): Promise<EmotionDecision | null> {
  try {
    const beforeLines = input.before.map((s) => `${s.ja}（${s.zh}）`);
    const answers = await askJudge(
      judgeConfig,
      {
        角色: input.characterName,
        制作人这句话: input.userSaid,
        这条回复前面几段: beforeLines.length > 0 ? beforeLines : "（这是回复的第一段）",
        这一段台词: input.segment.ja,
        这一段的中文字幕: input.segment.zh,
      },
      {
        emotion: CALL_EMOTION_QUESTION,
        nod: CALL_NOD_QUESTION,
      },
      {
        fetchImpl: opts?.fetchImpl,
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs ?? EMOTION_JUDGE_TIMEOUT_MS,
        statusTracker: opts?.statusTracker,
      },
    );
    const minProbability = getJudgeThresholds(judgeConfig).emotion;
    return decideEmotionAndNod(answers, minProbability);
  } catch {
    return null;
  }
}
