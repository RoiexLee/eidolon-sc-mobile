// ADR-0020 cache-friendly system prompt assembler for local direct LLM turns.
// Splits prompt into:
//   - messages[0] (`cache: true`): stable prefix (character sheet, birthday, world setting,
//     songs/lives, facts, bilingual <ja>/<zh> format instructions, producer profile)
//   - messages[1] (`cache: false`): dynamic per-turn context ("# 此刻": current time, weather,
//     today's birthdays / holidays / anniversaries)

import type { ProducerProfile } from "@/lib/api";
import type { BundledCharacter, BundledWorld } from "../catalogTypes";
import type { LlmMessage } from "../llm/types";
import { buildHerNowSection } from "./herNow";
import {
  buildProducerNowLines,
  buildProducerPrompt,
  effectiveTimeZone,
  type ProducerOccasion,
} from "./producer";
import { getZonedDateTimeParts, herBirthdayLine } from "./today";
import type { TokyoWeather } from "./weather";
import { buildWorldPrompt, formatCharacterFacts } from "./world";

const DRAFT_MARKER = "<!-- 人设草稿：由后台模型根据剧情生成，尚未校对。校对完成后删除这一行。 -->";

// Faithful port of `backend/src/eidolon/reply_format.py` (`_FORMAT` + `_CUES`)
// without server-only `<photo>` or tool-call markup instructions.
const LOCAL_FORMAT_INSTRUCTIONS = `\
# 回复格式
无论用户用中文还是日语说话，你都只用日语回答，并给每句日语附上中文字幕。
把回复分成段，每段先写日语原文，紧接着写这段的中文字幕，格式如下：
<ja>日语原文</ja><zh>中文字幕</zh>
除了这些标签和标签里的内容，不要输出任何其他文字。

# 说话长度
像真人当面说话那样：接对方一句话，通常只回一两句。
- 平时只写一到两段，每段只有一句简短的口语。不写长句，不要把几件事塞进一段，也不要用「首先……其次……」这种条理分明的说法。
- 被要求讲一段事情时（包括回忆过去的事），可以多说几句，但最多四段左右；讲到自然的停顿处就停下，剩下的等对方追问再讲，不要一口气讲完。
- 不必每次都用提问收尾，话说完了自然停下就好。
- 对方一次问了几件事，每件都用一句话简短回应，不要漏掉，这时可以超过两段。
- 话多话少、怎么说仍以人设为准；这里只管一次说多少。

# 情绪与语气提示
让情绪自然地流露在日语的措辞里：感叹词、语气词、停顿、口语化的说法。但口吻和口癖始终以人设为准，不要为了显得有情绪而夸张。
日语原文可能会被念出来。情绪明显的段，可以在日语原文里加上语气提示，用方括号括起简短的英文描述，放在段首管整段，放在句中管它后面的部分。平常说话、交代事情的段不加，一次回复里通常只有一两段需要。例如：
<ja>[shyly] え、えっと……ありがとう。</ja><zh>那、那个……谢谢。</zh><ja>明日は十時に集合だよね。</ja><zh>明天是十点集合对吧。</zh>
<ja>そっか……[disappointed] 行けないんだ。</ja><zh>这样啊……去不了了啊。</zh>
常用的有 [happily] [excitedly] [shyly] [embarrassed] [sadly] [disappointed] [sulking] [angrily] [worried] [surprised] [gently] [teasing] [whispering] [laughing] [sleepy]，也可以自由描述，例如 [laughing nervously]，但不要超过四个英文单词。
- 每段最多两个语气提示；拿不准要不要加时就不加。
- 语气提示只写在 <ja> 里；<zh> 只翻译台词，不带语气提示。
- 只用方括号加英文，不要用圆括号、方头括号或其他括号，也不要用日语或中文写提示。`;

export interface BuildSystemPromptOptions {
  character: BundledCharacter;
  world: BundledWorld;
  allCharacters: BundledCharacter[];
  producer: ProducerProfile;
  now?: Date;
  tokyoWeather?: TokyoWeather | null;
  producerWeather?: TokyoWeather | null;
  producerTimeZone?: string;
  /** Optional formatted memories section injected into per-turn dynamic context (never static prefix). */
  memoriesBlock?: string | null;
  /** Optional formatted weekly schedule section injected into per-turn dynamic context. */
  scheduleBlock?: string | null;
  /** Optional affinity tier / turn feelings / warning / parting cues for per-turn dynamic context. */
  affinityLines?: readonly string[] | null;
  /** Talking occasion (`"typing"` default, `"in_call"` for voice calls, `"apart"` for reach-outs). */
  occasion?: ProducerOccasion;
  /** Optional timestamp of last contact with the producer, formatted into `# 此刻`. */
  lastContact?: Date | string | null;
  /** Optional hidden-cycle feeling/keeping lines appended at the end of `# 此刻`. */
  cycleLines?: readonly string[] | null;
  /** Optional override for the reply format instructions section (e.g. `buildFormatInstructions(voicedBy)`). */
  formatInstructions?: string | null;
  /** Optional photo capability / failure prompt lines injected into dynamic context. */
  photoPromptLines?: readonly string[] | null;
}

export type BuildTurnPromptInput = BuildSystemPromptOptions;

export interface BuiltPrompt {
  messages: LlmMessage[];
  stableText: string;
  dynamicText: string;
}

function cleanSheet(sheet: string): string {
  const trimmed = sheet.trim();
  if (trimmed.startsWith(DRAFT_MARKER)) {
    return trimmed.slice(DRAFT_MARKER.length).trim();
  }
  return trimmed;
}

function resolveLastContact(value?: Date | string | null): Date | null {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function buildSystemPrompt(opts: BuildSystemPromptOptions): BuiltPrompt {
  const now = opts.now ?? new Date();
  const producerTimeZone = effectiveTimeZone(opts.producer, opts.producerTimeZone);
  const localParts = getZonedDateTimeParts(now, producerTimeZone);
  const localToday = {
    year: localParts.year,
    month: localParts.month,
    day: localParts.day,
  };

  const stableParts: string[] = [];
  const sheet = cleanSheet(opts.character.sheet);
  if (sheet) {
    stableParts.push(sheet);
  }

  const birthdayLine = herBirthdayLine(opts.character);
  if (birthdayLine) {
    stableParts.push(birthdayLine);
  }

  const worldPrompt = buildWorldPrompt(opts.world, opts.character.name, localToday);
  if (worldPrompt) {
    stableParts.push(worldPrompt);
  }

  const factsPrompt = formatCharacterFacts(opts.character.facts);
  if (factsPrompt) {
    stableParts.push(factsPrompt);
  }

  const customFormat = opts.formatInstructions?.trim();
  stableParts.push(customFormat || LOCAL_FORMAT_INSTRUCTIONS);
  stableParts.push(buildProducerPrompt(opts.producer));

  const stableText = stableParts.join("\n\n");

  const occasion: ProducerOccasion = opts.occasion ?? "typing";
  const lastContactDate = resolveLastContact(opts.lastContact);

  let herNowText = buildHerNowSection({
    character: opts.character,
    world: opts.world,
    allCharacters: opts.allCharacters,
    producer: opts.producer,
    now,
    producerTimeZone,
    tokyoWeather: opts.tokyoWeather,
    producerWeather: opts.producerWeather,
    lastContact: lastContactDate,
  });

  if (occasion !== "typing") {
    const typingProducerLines = buildProducerNowLines(
      opts.producer,
      now,
      producerTimeZone,
      lastContactDate,
      "typing",
    );
    const occasionProducerLines = buildProducerNowLines(
      opts.producer,
      now,
      producerTimeZone,
      lastContactDate,
      occasion,
    );
    const nowLines = herNowText.split("\n");
    nowLines.splice(1, typingProducerLines.length, ...occasionProducerLines);
    herNowText = nowLines.join("\n");
  }

  const cycleLines = (opts.cycleLines ?? [])
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (cycleLines.length > 0) {
    herNowText = `${herNowText}\n${cycleLines.join("\n")}`;
  }

  // Keep ADR-0020 static prefix untouched; append non-empty per-turn dynamic blocks only.
  const dynamicSections: string[] = [herNowText];
  const scheduleBlock = opts.scheduleBlock?.trim();
  if (scheduleBlock) {
    dynamicSections.push(scheduleBlock);
  }
  const affinityLines = (opts.affinityLines ?? [])
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (affinityLines.length > 0) {
    dynamicSections.push(affinityLines.join("\n"));
  }
  const photoPromptLines = (opts.photoPromptLines ?? [])
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (photoPromptLines.length > 0) {
    dynamicSections.push(photoPromptLines.join("\n"));
  }
  const memoriesBlock = opts.memoriesBlock?.trim();
  if (memoriesBlock) {
    dynamicSections.push(memoriesBlock);
  }
  const dynamicText = dynamicSections.join("\n\n");

  const messages: LlmMessage[] = [
    { role: "system", content: stableText, cache: true },
    { role: "system", content: dynamicText, cache: false },
  ];

  return {
    messages,
    stableText,
    dynamicText,
  };
}
