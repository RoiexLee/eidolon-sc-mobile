import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getBundledCharacter, listBundledPlaces } from "@mobile/engine/catalog";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import { recordAchievementProgress } from "@mobile/engine/gameplay/achievements";
import { adjustAffinity } from "@mobile/engine/gameplay/affinity";
import {
  deleteLetter,
  detectDueLetterCandidates,
  formatRecentLettersForPrompt,
  getLetterDetail,
  getUnreadLetterCharacterIds,
  listLetters,
  markLetterPopped,
  markLetterRead,
  maybeTriggerLocalLetter,
  parseLetterOutput,
  synthesizeLetterVoiceBlock,
} from "@mobile/engine/letters/letters";
import type { LocalLlmSettings } from "@mobile/engine/llm/types";
import {
  addMomentComment,
  COMMENT_LENGTH,
  deleteMomentComment,
  drawCandidatePlaces,
  formatRecentMomentsForPrompt,
  getMomentImage,
  getUnseenMomentsCount,
  isMomentsEnabled,
  listMoments,
  maybeTriggerLocalMoment,
  MomentAlreadyCommentedError,
  MomentCommentInvalidError,
  MomentNotFoundError,
  MomentsOffError,
  pruneExpiredMoments,
  setMomentLiked,
  setMomentsEnabled,
} from "@mobile/engine/moments/moments";
import { createServiceStatusTracker } from "@mobile/engine/serviceStatus";

const encoder = new TextEncoder();

function makeSettings(): LocalLlmSettings {
  return {
    chat: {
      providerId: "openai",
      protocol: "openai",
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test-key-12345678",
      model: "gpt-test",
    },
  };
}

function makeSseResponse(chunks: string[]): Response {
  const frames = [
    ...chunks.map(
      (text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    ),
    "data: [DONE]\n\n",
  ];
  let idx = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < frames.length) {
        controller.enqueue(encoder.encode(frames[idx++]));
      } else {
        controller.close();
      }
    },
  });
  return new Response(stream as unknown as BodyInit, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function seedConversationWithTurn(
  store: LocalStore,
  characterId: string,
  atIso: string,
  userText = "今天练习辛苦啦",
): Promise<string> {
  const conv = await store.createConversation(characterId);
  await store.appendTurnMessages(conv.id, {
    userText,
    userCreatedAt: atIso,
    reply: {
      ja: "ありがとうございます、プロデューサーさん！",
      zh: "谢谢你，制作人！",
      segments: [{ ja: "ありがとうございます、プロデューサーさん！", zh: "谢谢你，制作人！" }],
      rawContent: "<ja>ありがとうございます、プロデューサーさん！</ja><zh>谢谢你，制作人！</zh>",
      createdAt: atIso,
    },
  });
  return conv.id;
}

// ===========================================================================
// Module 1: Local Letters Engine Tests
// ===========================================================================

describe("Letters engine — 6 occasions detection, deduplication & generation", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await store.close();
  });

  it("detects close, intimate, complete, her_birthday, producer_birthday, and anniversary occasions with exact rules", async () => {
    const tz = "Asia/Shanghai";

    // 1. close & intimate
    const day1 = new Date("2026-05-10T10:00:00+08:00");
    await adjustAffinity(store, "mano", 20, { now: day1 }); // 50 -> 70 (close)
    const closeCandidates = detectDueLetterCandidates(store, { timezone: tz, now: day1 });
    expect(closeCandidates.find((c) => c.characterId === "mano")?.occasions).toEqual(["close"]);

    await adjustAffinity(store, "mano", 20, { now: day1 }); // 70 -> 90 (intimate)
    const bothCandidates = detectDueLetterCandidates(store, { timezone: tz, now: day1 });
    expect(bothCandidates.find((c) => c.characterId === "mano")?.occasions).toEqual([
      "intimate",
      "close",
    ]);

    // 2. complete (unlock all 4 per-character achievements for hiori)
    await adjustAffinity(store, "hiori", 40, { now: day1 }); // 90 (intimate)
    await recordAchievementProgress(store, {
      characterId: "hiori",
      now: day1,
      turns: 3000,
      callTime: 20 * 60 * 60,
      gifts: 100,
      tier: "intimate",
    });
    const hioriCand = detectDueLetterCandidates(store, {
      timezone: tz,
      now: day1,
      characterId: "hiori",
    });
    expect(hioriCand).toHaveLength(1);
    expect(hioriCand[0].occasions).toEqual(["intimate", "close", "complete"]);

    // 3. her_birthday (Mano's birthday is 04-25; requires >= close)
    const manoBday = new Date("2026-04-25T10:00:00+08:00");
    const manoBdayCand = detectDueLetterCandidates(store, {
      timezone: tz,
      now: manoBday,
      characterId: "mano",
    });
    expect(manoBdayCand[0].occasions).toContain("her_birthday");

    // Meguru (07-22) at default trust (50) does NOT get her_birthday letter
    const meguruBday = new Date("2026-07-22T10:00:00+08:00");
    expect(
      detectDueLetterCandidates(store, {
        timezone: tz,
        now: meguruBday,
        characterId: "meguru",
      }),
    ).toEqual([]);

    // 4. producer_birthday (single winner: highest tier -> most turns -> idol order)
    await store.saveProfile({
      form_of_address: "制作人",
      gender: "male",
      timezone: tz,
      birthday: { month: 8, day: 15 },
      city: null,
    });
    await seedConversationWithTurn(store, "meguru", "2026-05-01T10:00:00+08:00");
    await seedConversationWithTurn(store, "kogane", "2026-05-01T10:00:00+08:00");
    await seedConversationWithTurn(store, "kogane", "2026-05-02T10:00:00+08:00");
    // Give mano a turn too — mano is intimate (higher tier than trust kogane), so mano wins!
    await seedConversationWithTurn(store, "mano", "2026-05-01T10:00:00+08:00");

    const prodBday = new Date("2026-08-15T10:00:00+08:00");
    const prodBdayCands = detectDueLetterCandidates(store, { timezone: tz, now: prodBday });
    const prodBdayWriters = prodBdayCands.filter((c) => c.occasions.includes("producer_birthday"));
    expect(prodBdayWriters.map((c) => c.characterId)).toEqual(["mano"]);

    // 5. anniversary (100 days & 1 full year since first talk on 2026-05-01)
    // 2026-05-01 + 100 days = 2026-08-09
    const day100 = new Date("2026-08-09T10:00:00+08:00");
    const anniv100 = detectDueLetterCandidates(store, {
      timezone: tz,
      now: day100,
      characterId: "meguru",
    });
    expect(anniv100).toHaveLength(1);
    expect(anniv100[0].occasions).toEqual(["anniversary"]);

    const year1 = new Date("2027-05-01T10:00:00+08:00");
    const annivYear1 = detectDueLetterCandidates(store, {
      timezone: tz,
      now: year1,
      characterId: "meguru",
    });
    expect(annivYear1).toHaveLength(1);
    expect(annivYear1[0].occasions).toEqual(["anniversary"]);

    // Cold / cooling character is excluded even on anniversary
    await adjustAffinity(store, "meguru", -50, { now: year1 });
    expect(
      detectDueLetterCandidates(store, {
        timezone: tz,
        now: year1,
        characterId: "meguru",
      }),
    ).toEqual([]);
  });

  it("parses both JSON and XML-tag letter outputs and requires at least 2 paragraphs", () => {
    const jsonText = JSON.stringify({
      salutation: "[softly] プロデューサーさんへ",
      paragraphs: [
        { ja: "[smiling] いつも支えてくれてありがとう。", zh: "[smiling] 谢谢你一直支持我。" },
        { ja: "これからも一緒に頑張ろうね。", zh: "今后也一起加油吧。" },
      ],
      sources: ["最近聊过练习"],
    });
    const parsedJson = parseLetterOutput(`Here is the letter:\n${jsonText}`);
    expect(parsedJson).not.toBeNull();
    expect(parsedJson!.salutation).toBe("[softly] プロデューサーさんへ");
    expect(parsedJson!.paragraphs).toHaveLength(2);
    // Cues kept in ja for TTS, stripped from zh
    expect(parsedJson!.paragraphs[0].ja).toBe("[smiling] いつも支えてくれてありがとう。");
    expect(parsedJson!.paragraphs[0].zh).toBe("谢谢你一直支持我。");

    // XML fallback format
    const xmlText =
      "<salutation>プロデューサーさんへ</salutation>" +
      "<ja>今日はありがとう。</ja><zh>今天谢谢你。</zh>" +
      "<ja>また明日ね。</ja><zh>明天见哦。</zh>";
    const parsedXml = parseLetterOutput(xmlText);
    expect(parsedXml).not.toBeNull();
    expect(parsedXml!.paragraphs).toHaveLength(2);

    // Only 1 paragraph -> rejected
    const onePara = JSON.stringify({
      salutation: "プロデューサーさんへ",
      paragraphs: [{ ja: "ありがとう。", zh: "谢谢。" }],
    });
    expect(parseLetterOutput(onePara)).toBeNull();
  });

  it("triggers letter generation via LLM, deduplicates per character/day & per occasion, and enforces single-flight lock", async () => {
    const tz = "Asia/Shanghai";
    const now = new Date("2026-05-10T10:00:00+08:00");
    await seedConversationWithTurn(store, "mano", "2026-05-01T10:00:00+08:00");
    await adjustAffinity(store, "mano", 20, { now }); // close

    const tracker = createServiceStatusTracker();
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const letterJson = JSON.stringify({
      salutation: "[softly] プロデューサーさんへ",
      paragraphs: [
        { ja: "[smiling] いつも近くで見守ってくれてありがとう。", zh: "谢谢你一直在身边守望着我。" },
        { ja: "最近は前よりもっと素直に話せるようになった気がします。", zh: "最近觉得比以前更能坦率地和你说话了。" },
        { ja: "これからもよろしくお願いします。", zh: "今后也请多多关照。" },
      ],
      sources: ["最近聊过练习"],
    });

    const fetchMock: typeof fetch = vi.fn(async () => {
      await gate;
      return makeSseResponse([letterJson]);
    });

    const p1 = maybeTriggerLocalLetter({
      store,
      settings: makeSettings(),
      timezone: tz,
      now,
      characterId: "mano",
      fetchImpl: fetchMock,
      statusTracker: tracker,
    });
    // Concurrent trigger exits immediately due to single-flight lock
    const p2 = maybeTriggerLocalLetter({
      store,
      settings: makeSettings(),
      timezone: tz,
      now,
      characterId: "mano",
      fetchImpl: fetchMock,
      statusTracker: tracker,
    });

    expect(await p2).toBeNull();
    releaseFetch();
    const created = await p1;

    expect(created).not.toBeNull();
    expect(created!.character_id).toBe("mano");
    expect(created!.occasions).toEqual(["close"]);
    expect(created!.day).toBe("2026-05-10");
    expect(created!.read).toBe(false);
    expect(created!.popped).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(tracker.snapshot(["chat_llm"], now).services[0].status).toBe("ok");

    // Re-triggering on the same day or next day for the same `close` occasion returns null
    expect(
      await maybeTriggerLocalLetter({
        store,
        settings: makeSettings(),
        timezone: tz,
        now,
        characterId: "mano",
        fetchImpl: fetchMock,
      }),
    ).toBeNull();

    const nextDay = new Date("2026-05-11T10:00:00+08:00");
    expect(
      await maybeTriggerLocalLetter({
        store,
        settings: makeSettings(),
        timezone: tz,
        now: nextDay,
        characterId: "mano",
        fetchImpl: fetchMock,
      }),
    ).toBeNull();

    // Prompt recall section formats the written letter cleanly without delivery cues
    const recall = formatRecentLettersForPrompt(store, "mano");
    expect(recall).not.toBeNull();
    expect(recall!).toContain("# 你写给制作人的信");
    expect(recall!).toContain("2026年5月10日（第一次和他更近了一步）");
    expect(recall!).toContain("プロデューサーさんへ");
    expect(recall!).not.toContain("[softly]");
    expect(recall!).not.toContain("[smiling]");
  });

  it("returns exact LetterSummary & LetterDetail with signature mapping, optional external music URL, read/popped/delete, and Fish TTS voice blocks 0..N", async () => {
    const now = new Date("2026-05-10T10:00:00+08:00");
    await adjustAffinity(store, "mano", 20, { now }); // close

    const fetchLlm: typeof fetch = vi.fn(async () =>
      makeSseResponse([
        JSON.stringify({
          salutation: "[softly] プロデューサーさんへ",
          paragraphs: [
            { ja: "[smiling] 最初の一段目です。", zh: "这是第一段。" },
            { ja: "二段目のメッセージです。", zh: "这是第二段。" },
          ],
          sources: [],
        }),
      ]),
    );

    const summary = await maybeTriggerLocalLetter({
      store,
      settings: makeSettings(),
      timezone: "Asia/Shanghai",
      now,
      characterId: "mano",
      fetchImpl: fetchLlm,
    });
    expect(summary).not.toBeNull();

    // listLetters
    const listed = listLetters(store);
    expect(listed.letters).toHaveLength(1);
    expect(listed.letters[0]).toEqual({
      id: summary!.id,
      character_id: "mano",
      occasions: ["close"],
      day: "2026-05-10",
      read: false,
      popped: false,
    });
    expect(getUnreadLetterCharacterIds(store).has("mano")).toBe(true);

    // getLetterDetail without external assetSourceUrl -> music is null (silent opening supported)
    const detailSilent = getLetterDetail(store, summary!.id, {
      assetUrlMapper: (uri) => (uri ? uri.replace("bundle://", "https://local.asset/") : null),
      assetSourceUrl: null,
    });
    expect(detailSilent).not.toBeNull();
    expect(detailSilent!.salutation).toBe("プロデューサーさんへ");
    expect(detailSilent!.paragraphs).toEqual([
      { ja: "最初の一段目です。", zh: "这是第一段。" },
      { ja: "二段目のメッセージです。", zh: "这是第二段。" },
    ]);
    expect(detailSilent!.signature).toEqual({
      image: "https://local.asset/signatures/mano.webp",
      text: getBundledCharacter("mano")!.name,
    });
    expect(detailSilent!.music).toBeNull();
    expect(detailSilent!.voice).toEqual([
      `/api/letters/${summary!.id}/voice/0`,
      `/api/letters/${summary!.id}/voice/1`,
      `/api/letters/${summary!.id}/voice/2`,
    ]);

    // getLetterDetail with external assetSourceUrl -> resolves exact music URL & climax/fade/loop
    const detailWithMusic = getLetterDetail(store, summary!.id, {
      assetSourceUrl: "https://cdn.example.com/assets/",
      hasTts: false,
    });
    expect(detailWithMusic!.music).toEqual({
      url: "https://cdn.example.com/assets/letters/music/close.m4a",
      climax: 71,
      fade: null,
      loop: null,
    });
    expect(detailWithMusic!.voice).toBeNull();

    // Synthesize voice blocks 0, 1, 2 via Fish Audio TTS & track status
    const tracker = createServiceStatusTracker();
    const spokenTexts: string[] = [];
    const fishFetch: typeof fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { text: string; reference_id: string };
      spokenTexts.push(body.text);
      expect(body.reference_id).toBe(getBundledCharacter("mano")!.voice_id);
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x01]), {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    });

    const b0 = await synthesizeLetterVoiceBlock(
      store,
      summary!.id,
      0,
      { apiKey: "fish-key-123" },
      { fetchImpl: fishFetch, statusTracker: tracker, now },
    );
    const b1 = await synthesizeLetterVoiceBlock(
      store,
      summary!.id,
      1,
      { apiKey: "fish-key-123" },
      { fetchImpl: fishFetch, statusTracker: tracker, now },
    );
    const b2 = await synthesizeLetterVoiceBlock(
      store,
      summary!.id,
      2,
      { apiKey: "fish-key-123" },
      { fetchImpl: fishFetch, statusTracker: tracker, now },
    );
    const outOfRange = await synthesizeLetterVoiceBlock(
      store,
      summary!.id,
      3,
      { apiKey: "fish-key-123" },
      { fetchImpl: fishFetch, statusTracker: tracker, now },
    );

    expect(b0?.contentType).toBe("audio/mpeg");
    expect(b0?.bytes.byteLength).toBe(4);
    expect(b1?.contentType).toBe("audio/mpeg");
    expect(b2?.contentType).toBe("audio/mpeg");
    expect(outOfRange).toBeNull();
    expect(spokenTexts).toEqual([
      "[softly]プロデューサーさんへ",
      "[smiling]最初の一段目です。",
      "二段目のメッセージです。",
    ]);
    expect(tracker.snapshot(["tts"], now).services[0].status).toBe("ok");

    // Failed Fish TTS call records tts failure in statusTracker
    const failingFish: typeof fetch = vi.fn(async () => new Response("error", { status: 502 }));
    await expect(
      synthesizeLetterVoiceBlock(
        store,
        summary!.id,
        0,
        { apiKey: "fish-key-123" },
        { fetchImpl: failingFish, statusTracker: tracker, now },
      ),
    ).rejects.toThrow();
    expect(tracker.snapshot(["tts"], now).services[0].status).toBe("unsteady");

    // markLetterPopped, markLetterRead, deleteLetter
    expect(await markLetterPopped(store, summary!.id, now)).toBe(true);
    expect(await markLetterRead(store, summary!.id, now)).toBe(true);
    expect(await markLetterRead(store, 999999, now)).toBe(false);

    const afterMark = listLetters(store).letters[0];
    expect(afterMark.popped).toBe(true);
    expect(afterMark.read).toBe(true);
    expect(getUnreadLetterCharacterIds(store).size).toBe(0);

    expect(await deleteLetter(store, summary!.id)).toBe(true);
    expect(await deleteLetter(store, summary!.id)).toBe(false);
    expect(listLetters(store).letters).toEqual([]);
    expect(getLetterDetail(store, summary!.id)).toBeNull();
  });

  it("rewrites an overly long letter (> 330 Japanese chars) once shorter and keeps the shorter version", async () => {
    const now = new Date("2026-05-10T10:00:00+08:00");
    await adjustAffinity(store, "mano", 20, { now }); // close

    const longBody = "あ".repeat(180);
    const longJson = JSON.stringify({
      salutation: "プロデューサーさんへ",
      paragraphs: [
        { ja: longBody, zh: "很长的第一段。" },
        { ja: longBody, zh: "很长的第二段。" },
      ],
      sources: [],
    });
    const shortJson = JSON.stringify({
      salutation: "プロデューサーさんへ",
      paragraphs: [
        { ja: "いつも本当にありがとうございます。", zh: "一直以来真的非常感谢你。" },
        { ja: "これからもそばで頑張りますね。", zh: "今后我也会在你身边继续努力的。" },
      ],
      sources: [],
    });

    let calls = 0;
    const fetchMock: typeof fetch = vi.fn(async (_url, init) => {
      calls += 1;
      if (calls === 2) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages: Array<{ role: string; content: string }>;
        };
        expect(body.messages[body.messages.length - 1].content).toContain("正文太长了");
        return makeSseResponse([shortJson]);
      }
      return makeSseResponse([longJson]);
    });

    const summary = await maybeTriggerLocalLetter({
      store,
      settings: makeSettings(),
      timezone: "Asia/Shanghai",
      now,
      characterId: "mano",
      fetchImpl: fetchMock,
    });
    expect(summary).not.toBeNull();
    expect(calls).toBe(2);

    const detail = getLetterDetail(store, summary!.id);
    expect(detail!.paragraphs[0].ja).toBe("いつも本当にありがとうございます。");
  });

  it("handles Feb 29 producer birthday on Feb 28 in non-leap years and allows both 100-day and 1-year anniversary in the same calendar year", async () => {
    const tz = "Asia/Shanghai";

    // Producer born on Feb 29 -> triggers on Feb 28 in non-leap year 2026
    await store.saveProfile({
      form_of_address: "制作人",
      gender: "male",
      timezone: tz,
      birthday: { month: 2, day: 29 },
      city: null,
    });
    // First talk on 2025-11-01 -> 100 days later is 2026-02-09; 1-year anniversary is 2026-11-01 (both in 2026!)
    await seedConversationWithTurn(store, "mano", "2025-11-01T10:00:00+08:00");

    const feb28 = new Date("2026-02-28T10:00:00+08:00");
    const leapCands = detectDueLetterCandidates(store, { timezone: tz, now: feb28 });
    expect(leapCands.find((c) => c.characterId === "mano")?.occasions).toEqual([
      "producer_birthday",
    ]);

    // Write the 100-day anniversary letter on 2026-02-09
    const fetchOk: typeof fetch = vi.fn(async () =>
      makeSseResponse([
        JSON.stringify({
          salutation: "プロデューサーさんへ",
          paragraphs: [
            { ja: "出会ってから100日が経ちましたね。", zh: "认识以来已经过了100天呢。" },
            { ja: "これからもよろしくね。", zh: "今后也请多关照。" },
          ],
          sources: [],
        }),
      ]),
    );
    const day100 = new Date("2026-02-09T10:00:00+08:00");
    const letter100 = await maybeTriggerLocalLetter({
      store,
      settings: makeSettings(),
      timezone: tz,
      now: day100,
      characterId: "mano",
      fetchImpl: fetchOk,
    });
    expect(letter100?.occasions).toEqual(["anniversary"]);

    // On 2026-11-01 (same year!), 1-year anniversary MUST still trigger
    const year1 = new Date("2026-11-01T10:00:00+08:00");
    const year1Cands = detectDueLetterCandidates(store, {
      timezone: tz,
      now: year1,
      characterId: "mano",
    });
    expect(year1Cands).toHaveLength(1);
    expect(year1Cands[0].occasions).toEqual(["anniversary"]);
  });

  it("skips letter generation cleanly when LLM settings are missing or LLM fails", async () => {
    const now = new Date("2026-05-10T10:00:00+08:00");
    await adjustAffinity(store, "mano", 20, { now }); // close

    expect(
      await maybeTriggerLocalLetter({
        store,
        settings: null,
        timezone: "Asia/Shanghai",
        now,
      }),
    ).toBeNull();

    const tracker = createServiceStatusTracker();
    const failingFetch: typeof fetch = vi.fn(async () => {
      throw new Error("timeout");
    });
    expect(
      await maybeTriggerLocalLetter({
        store,
        settings: makeSettings(),
        timezone: "Asia/Shanghai",
        now,
        fetchImpl: failingFetch,
        statusTracker: tracker,
      }),
    ).toBeNull();
    expect(tracker.snapshot(["chat_llm"], now).services[0].status).toBe("down");
    expect(listLetters(store).letters).toEqual([]);
  });
});

// ===========================================================================
// Module 2: Local Moments Engine Tests
// ===========================================================================

describe("Moments engine — switch, posting, places, images, likes, comments & unseen", () => {
  let store: LocalStore;

  beforeEach(() => {
    store = new LocalStore(openNodeSqlite(":memory:"));
  });

  afterEach(async () => {
    await store.close();
  });

  it("defaults moments_enabled to true, toggles cleanly, and refuses API calls with 409 when off", async () => {
    expect(isMomentsEnabled(store)).toBe(true);
    await setMomentsEnabled(store, false);
    expect(isMomentsEnabled(store)).toBe(false);

    await expect(listMoments(store)).rejects.toBeInstanceOf(MomentsOffError);
    expect(() => getUnseenMomentsCount(store)).toThrow(MomentsOffError);
    expect(() => getMomentImage(store, 1)).toThrow(MomentsOffError);
    await expect(setMomentLiked(store, 1, true)).rejects.toBeInstanceOf(MomentsOffError);
    await expect(addMomentComment(store, 1, "你好")).rejects.toBeInstanceOf(MomentsOffError);
    await expect(deleteMomentComment(store, 1)).rejects.toBeInstanceOf(MomentsOffError);

    await setMomentsEnabled(store, true);
    expect(isMomentsEnabled(store)).toBe(true);
    const res = await listMoments(store);
    expect(res.moments).toEqual([]);
    expect(getUnseenMomentsCount(store)).toEqual({ unseen: false, count: 0 });
  });

  it("draws candidate places honoring indoor filter on wet weather, season/slot, and 30-day recency exclusion", () => {
    const mano = getBundledCharacter("mano")!;
    const noonSpring = new Date("2026-04-15T13:00:00+09:00");
    const indoorCats = new Set(["cafe", "books", "mall", "museum", "bath", "venue"]);

    // Rainy day -> strictly indoor places
    const rainyPlaces = drawCandidatePlaces(mano, noonSpring, new Set(), {
      roofed: true,
      random: () => 0.1,
    });
    expect(rainyPlaces.length).toBeGreaterThan(0);
    expect(rainyPlaces.length).toBeLessThanOrEqual(4);
    for (const place of rainyPlaces) {
      expect(indoorCats.has(place.category)).toBe(true);
    }

    // Used places are excluded
    const excluded = new Set(rainyPlaces.map((p) => p.id));
    const nextDraw = drawCandidatePlaces(mano, noonSpring, excluded, {
      roofed: true,
      random: () => 0.1,
    });
    for (const place of nextDraw) {
      expect(excluded.has(place.id)).toBe(false);
    }

    // Verify bundled place pool is non-empty
    expect(listBundledPlaces().length).toBeGreaterThan(50);
  });

  it("triggers a foreground moment with place, weather, circle reactions, and optional generated image", async () => {
    const tz = "Asia/Shanghai";
    const postTime = new Date("2026-05-10T14:00:00+08:00");
    await seedConversationWithTurn(store, "mano", "2026-05-09T10:00:00+08:00");

    const tracker = createServiceStatusTracker();
    let capturedPromptText = "";
    const llmFetch: typeof fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<{ role: string; content: string }>;
      };
      capturedPromptText = body.messages.map((m) => m.content).join("\n");
      // Extract the first candidate place id and circle member id from the prompt
      const placeMatch = /# 地点候选[\s\S]*?- ([a-z0-9_-]+)：/.exec(capturedPromptText);
      const circleMatch = /# 圈子成员[\s\S]*?## ([a-z0-9_-]+)：/.exec(capturedPromptText);
      const chosenPlace = placeMatch?.[1] ?? "none";
      const circleId = circleMatch?.[1] ?? "hiori";

      return makeSseResponse([
        `<post><ja>今日はいい天気で、お散歩が気持ちよかったです♪</ja><zh>今天天气真好，散步好舒服♪</zh></post>\n`,
        `<image>\ncomposition: scenery\nplace: park, spring, sunny\nnote: 阳光很好的公园小路\n</image>\n`,
        `<place>${chosenPlace}</place>\n`,
        `<likes>${circleId}</likes>\n`,
        `<comment from="${circleId}"><ja>素敵だね！</ja><zh>真棒呢！</zh></comment>`,
      ]);
    });

    const fakePng = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x20]);
    const imageGen = vi.fn(async (char, caption) => {
      expect(char.id).toBe("mano");
      expect(caption).toContain("阳光很好的公园小路");
      return { bytes: fakePng, mime: "image/webp" };
    });

    const created = await maybeTriggerLocalMoment({
      store,
      settings: makeSettings(),
      timezone: tz,
      now: postTime,
      fetchImpl: llmFetch,
      statusTracker: tracker,
      tokyoWeather: { kind: "clear", temperature: 22, summary: "晴，22°C" },
      generateImage: imageGen,
      random: () => 0.15,
    });

    expect(created).not.toBeNull();
    expect(created!.character_id).toBe("mano");
    expect(created!.ja).toBe("今日はいい天気で、お散歩が気持ちよかったです♪");
    expect(created!.zh).toBe("今天天气真好，散步好舒服♪");
    expect(created!.image).toBe(`/api/moments/${created!.id}/image`);
    expect(created!.place).not.toBeNull();
    expect(created!.place!.map).toContain("uri.amap.com");
    expect(created!.weather).toEqual({ kind: "clear", temperature: 22 });
    expect(created!.likes.length).toBe(1);
    expect(created!.comments.length).toBe(1);
    expect(imageGen).toHaveBeenCalledTimes(1);
    expect(tracker.snapshot(["chat_llm"], postTime).services[0].status).toBe("ok");

    // Binary image retrieval works
    const img = getMomentImage(store, created!.id, postTime);
    expect(img).not.toBeNull();
    expect(img!.contentType).toBe("image/webp");
    expect(Array.from(img!.bytes)).toEqual(Array.from(fakePng));

    // Unseen badge is lit before opening timeline, cleared after listMoments
    expect(getUnseenMomentsCount(store, postTime)).toEqual({ unseen: true, count: 1 });
    const timeline = await listMoments(store, { now: postTime });
    expect(timeline.moments).toHaveLength(1);
    expect(timeline.moments[0].id).toBe(created!.id);
    expect(getUnseenMomentsCount(store, postTime)).toEqual({ unseen: false, count: 0 });
  });

  it("posts text-only moment when generateImage is omitted or fails, and enforces quiet hours, cooldown & daily cap", async () => {
    const tz = "Asia/Shanghai";
    await seedConversationWithTurn(store, "mano", "2026-05-09T10:00:00+08:00");
    await seedConversationWithTurn(store, "hiori", "2026-05-09T10:00:00+08:00");
    await seedConversationWithTurn(store, "meguru", "2026-05-09T10:00:00+08:00");

    const okLlm: typeof fetch = vi.fn(async () =>
      makeSseResponse([
        "<post><ja>レッスン終わったよ！</ja><zh>训练结束啦！</zh></post><place>none</place><likes></likes>",
      ]),
    );

    // 1. Quiet hours (23:30 and 06:30) -> refused
    expect(
      await maybeTriggerLocalMoment({
        store,
        settings: makeSettings(),
        timezone: tz,
        now: new Date("2026-05-10T23:30:00+08:00"),
        fetchImpl: okLlm,
      }),
    ).toBeNull();
    expect(
      await maybeTriggerLocalMoment({
        store,
        settings: makeSettings(),
        timezone: tz,
        now: new Date("2026-05-10T06:30:00+08:00"),
        fetchImpl: okLlm,
      }),
    ).toBeNull();

    // 2. Image generator throwing still posts text-only moment cleanly
    const t1 = new Date("2026-05-10T08:00:00+08:00");
    const m1 = await maybeTriggerLocalMoment({
      store,
      settings: makeSettings(),
      timezone: tz,
      now: t1,
      fetchImpl: okLlm,
      cooldownHours: 6,
      maxPerDay: 2,
      generateImage: async () => {
        throw new Error("image service unavailable");
      },
      random: () => 0.0,
    });
    expect(m1).not.toBeNull();
    expect(m1!.image).toBeNull();
    expect(getMomentImage(store, m1!.id, t1)).toBeNull();

    // 3. Within 6h cooldown (12:00) -> blocked
    const tTooSoon = new Date("2026-05-10T12:00:00+08:00");
    expect(
      await maybeTriggerLocalMoment({
        store,
        settings: makeSettings(),
        timezone: tz,
        now: tTooSoon,
        fetchImpl: okLlm,
        cooldownHours: 6,
        maxPerDay: 2,
      }),
    ).toBeNull();

    // 4. After 6h cooldown (14:30) -> posts 2nd moment from another character
    const t2 = new Date("2026-05-10T14:30:00+08:00");
    const m2 = await maybeTriggerLocalMoment({
      store,
      settings: makeSettings(),
      timezone: tz,
      now: t2,
      fetchImpl: okLlm,
      cooldownHours: 6,
      maxPerDay: 2,
      random: () => 0.0,
    });
    expect(m2).not.toBeNull();
    expect(m2!.character_id).not.toBe(m1!.character_id);

    // 5. Daily cap (maxPerDay = 2) reached even after cooldown (21:00) -> blocked
    const t3 = new Date("2026-05-10T21:00:00+08:00");
    expect(
      await maybeTriggerLocalMoment({
        store,
        settings: makeSettings(),
        timezone: tz,
        now: t3,
        fetchImpl: okLlm,
        cooldownHours: 6,
        maxPerDay: 2,
      }),
    ).toBeNull();
  });

  it("supports liking/unliking, commenting with LLM character reply, unseen re-lighting, deleting comment, and prompt formatting", async () => {
    const tz = "Asia/Shanghai";
    const tPost = new Date("2026-05-10T10:00:00+08:00");
    await seedConversationWithTurn(store, "mano", "2026-05-09T10:00:00+08:00");
    await adjustAffinity(store, "mano", 20, { now: tPost }); // close tier

    const postFetch: typeof fetch = vi.fn(async () =>
      makeSseResponse([
        "<post><ja>カフェで休憩中です</ja><zh>在咖啡厅休息中</zh></post><place>none</place><likes></likes>",
      ]),
    );
    const moment = await maybeTriggerLocalMoment({
      store,
      settings: makeSettings(),
      timezone: tz,
      now: tPost,
      fetchImpl: postFetch,
    });
    expect(moment).not.toBeNull();

    // Open timeline once -> unseen clears
    await listMoments(store, { now: tPost });
    expect(getUnseenMomentsCount(store, tPost)).toEqual({ unseen: false, count: 0 });

    // Like & unlike
    await setMomentLiked(store, moment!.id, true, tPost);
    expect((await listMoments(store, { now: tPost })).moments[0].producer_liked).toBe(true);
    await setMomentLiked(store, moment!.id, false, tPost);
    expect((await listMoments(store, { now: tPost })).moments[0].producer_liked).toBe(false);
    await setMomentLiked(store, moment!.id, true, tPost);

    // Non-existent moment -> 404
    await expect(setMomentLiked(store, 99999, true, tPost)).rejects.toBeInstanceOf(
      MomentNotFoundError,
    );

    // Invalid comment lengths (empty or > 140) -> 422
    await expect(addMomentComment(store, moment!.id, "   ", { now: tPost })).rejects.toBeInstanceOf(
      MomentCommentInvalidError,
    );
    await expect(
      addMomentComment(store, moment!.id, "あ".repeat(COMMENT_LENGTH + 1), { now: tPost }),
    ).rejects.toBeInstanceOf(MomentCommentInvalidError);

    // Valid comment triggers character LLM reply
    const tComment = new Date("2026-05-10T10:30:00+08:00");
    const tracker = createServiceStatusTracker();
    const replyFetch: typeof fetch = vi.fn(async () =>
      makeSseResponse([
        "<ja>[happily] プロデューサーさんも休憩してくださいね！</ja><zh>制作人也要好好休息哦！</zh>",
      ]),
    );

    const kept = await addMomentComment(store, moment!.id, "辛苦啦，好好休息！", {
      llmSettings: makeSettings(),
      timezone: tz,
      now: tComment,
      fetchImpl: replyFetch,
      statusTracker: tracker,
    });
    expect(kept).toEqual({
      text: "辛苦啦，好好休息！",
      commented_at: tComment.toISOString(),
    });
    expect(tracker.snapshot(["chat_llm"], tComment).services[0].status).toBe("ok");

    // Duplicate comment -> 409
    await expect(
      addMomentComment(store, moment!.id, "再评一条", { now: tComment }),
    ).rejects.toBeInstanceOf(MomentAlreadyCommentedError);

    // Character reply re-lights unseen dot!
    expect(getUnseenMomentsCount(store, tComment)).toEqual({ unseen: true, count: 1 });

    // Reading timeline returns producer comment + stripped character reply and clears unseen
    const afterReply = await listMoments(store, { now: tComment });
    expect(afterReply.moments[0].producer_comment).toEqual(kept);
    expect(afterReply.moments[0].reply).toEqual({
      ja: "プロデューサーさんも休憩してくださいね！",
      zh: "制作人也要好好休息哦！",
    });
    expect(getUnseenMomentsCount(store, tComment)).toEqual({ unseen: false, count: 0 });

    // Recent moments prompt formatter includes her post, producer like, comment, reply & close hint
    const promptSection = formatRecentMomentsForPrompt(store, "mano", 3, {
      timezone: tz,
      now: new Date("2026-05-10T12:00:00+08:00"),
    });
    expect(promptSection).not.toBeNull();
    expect(promptSection!).toContain("# 你最近发的朋友圈");
    expect(promptSection!).toContain("カフェで休憩中です");
    expect(promptSection!).toContain("制作人赞了；他评论「辛苦啦，好好休息！」");
    expect(promptSection!).toContain("你回了「プロデューサーさんも休憩してくださいね！」");
    expect(promptSection!).toContain("可以带一点期待");

    // Delete comment removes both producer comment and her reply, allowing commenting again
    await deleteMomentComment(store, moment!.id, undefined, tComment);
    const afterDelete = await listMoments(store, { now: tComment });
    expect(afterDelete.moments[0].producer_comment).toBeNull();
    expect(afterDelete.moments[0].reply).toBeNull();

    const recomment = await addMomentComment(store, moment!.id, "再补一句加油！", {
      now: tComment,
    });
    expect(recomment.text).toBe("再补一句加油！");
  });

  it("supports cursor pagination and characterId filtering in listMoments", async () => {
    const tz = "Asia/Shanghai";
    await seedConversationWithTurn(store, "mano", "2026-05-01T10:00:00+08:00");
    await seedConversationWithTurn(store, "hiori", "2026-05-01T10:00:00+08:00");

    const db = store.getDatabase();
    db.run(
      `INSERT INTO moments (character_id, ja, zh, segments_json, place_id, liked, seen, created_at)
       VALUES ('mano', '1st', '第一条', '{}', NULL, 0, 0, '2026-05-10T08:00:00.000Z')`,
    );
    db.run(
      `INSERT INTO moments (character_id, ja, zh, segments_json, place_id, liked, seen, created_at)
       VALUES ('hiori', '2nd', '第二条', '{}', NULL, 0, 0, '2026-05-10T10:00:00.000Z')`,
    );
    db.run(
      `INSERT INTO moments (character_id, ja, zh, segments_json, place_id, liked, seen, created_at)
       VALUES ('mano', '3rd', '第三条', '{}', NULL, 0, 0, '2026-05-10T12:00:00.000Z')`,
    );

    const now = new Date("2026-05-11T00:00:00.000Z");
    const page1 = await listMoments(store, { limit: 2, now, markSeen: false });
    expect(page1.moments.map((m) => m.ja)).toEqual(["3rd", "2nd"]);
    expect(page1.next_cursor).toBe(page1.moments[1].id);

    const page2 = await listMoments(store, {
      limit: 2,
      cursor: page1.next_cursor!,
      now,
      markSeen: false,
    });
    expect(page2.moments.map((m) => m.ja)).toEqual(["1st"]);
    expect(page2.next_cursor).toBeNull();

    const manoOnly = await listMoments(store, { characterId: "mano", now, markSeen: false });
    expect(manoOnly.moments.map((m) => m.ja)).toEqual(["3rd", "1st"]);
    // markSeen: false kept unseen count intact
    expect(getUnseenMomentsCount(store, now)).toEqual({ unseen: true, count: 3 });

    // Silence unused tz lint
    expect(tz).toBe("Asia/Shanghai");
  });

  it("excludes moments older than 30 days from timeline, unseen count, image read, like and comment", async () => {
    const db = store.getDatabase();
    const imgBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46]);
    const oldRes = db.run(
      `INSERT INTO moments (character_id, ja, zh, segments_json, image_blob, image_mime, place_id, liked, seen, created_at)
       VALUES ('mano', '古い投稿', '旧动态', '{}', ?, 'image/webp', NULL, 0, 0, '2026-03-01T10:00:00.000Z')`,
      [imgBytes],
    );
    const oldId = oldRes.lastInsertRowid;
    const now = new Date("2026-05-10T10:00:00.000Z"); // > 30 days later

    expect((await listMoments(store, { now })).moments).toEqual([]);
    expect(getUnseenMomentsCount(store, now)).toEqual({ unseen: false, count: 0 });
    expect(getMomentImage(store, oldId, now)).toBeNull();
    await expect(setMomentLiked(store, oldId, true, now)).rejects.toBeInstanceOf(
      MomentNotFoundError,
    );
    await expect(addMomentComment(store, oldId, "你好", { now })).rejects.toBeInstanceOf(
      MomentNotFoundError,
    );
  });

  it("does not post moments or reply to comments when character is below trust or cooling down", async () => {
    const tz = "Asia/Shanghai";
    const now = new Date("2026-05-10T12:00:00+08:00");
    await seedConversationWithTurn(store, "mano", "2026-05-09T10:00:00+08:00");
    await adjustAffinity(store, "mano", -30, { now }); // 50 -> 20 (distant)

    const llmFetch: typeof fetch = vi.fn(async () =>
      makeSseResponse(["<ja>返信</ja><zh>回复</zh>"]),
    );

    // Distant character cannot post a moment
    expect(
      await maybeTriggerLocalMoment({
        store,
        settings: makeSettings(),
        timezone: tz,
        now,
        fetchImpl: llmFetch,
      }),
    ).toBeNull();
    expect(llmFetch).not.toHaveBeenCalled();

    // Seed an existing moment from mano; commenting while distant must NOT trigger LLM reply
    const inserted = store.getDatabase().run(
      `INSERT INTO moments (character_id, ja, zh, segments_json, place_id, liked, seen, created_at)
       VALUES ('mano', 'おはよう', '早安', '{}', NULL, 0, 1, ?)`,
      [now.toISOString()],
    );
    const kept = await addMomentComment(store, inserted.lastInsertRowid, "早安真乃", {
      llmSettings: makeSettings(),
      timezone: tz,
      now,
      fetchImpl: llmFetch,
    });
    expect(kept.text).toBe("早安真乃");
    expect(llmFetch).not.toHaveBeenCalled();
    expect((await listMoments(store, { now })).moments[0].reply).toBeNull();
  });

  it("discards in-flight character reply if the producer deletes their comment before reply finishes", async () => {
    const tz = "Asia/Shanghai";
    const now = new Date("2026-05-10T12:00:00+08:00");
    const inserted = store.getDatabase().run(
      `INSERT INTO moments (character_id, ja, zh, segments_json, place_id, liked, seen, created_at)
       VALUES ('mano', 'こんにちは', '你好', '{}', NULL, 0, 1, ?)`,
      [now.toISOString()],
    );
    const momentId = inserted.lastInsertRowid;

    let releaseReply!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseReply = resolve;
    });
    const slowReplyFetch: typeof fetch = vi.fn(async () => {
      await gate;
      return makeSseResponse(["<ja>ありがとう！</ja><zh>谢谢！</zh>"]);
    });

    const commentPromise = addMomentComment(store, momentId, "真不错！", {
      llmSettings: makeSettings(),
      timezone: tz,
      now,
      fetchImpl: slowReplyFetch,
    });

    // Wait a tick so user comment is persisted and LLM request is in-flight, then delete comment
    await new Promise((r) => setTimeout(r, 20));
    await deleteMomentComment(store, momentId, undefined, now);

    releaseReply();
    await commentPromise;

    const timeline = await listMoments(store, { now });
    expect(timeline.moments[0].producer_comment).toBeNull();
    expect(timeline.moments[0].reply).toBeNull();
    const commentRows = store
      .getDatabase()
      .all<{ id: number }>(`SELECT id FROM moment_comments WHERE moment_id = ?`, [momentId]);
    expect(commentRows).toEqual([]);
  });

  it("physically prunes moments older than 30 days (including image_blob & comments) while preserving recent moments", async () => {
    const db = store.getDatabase();
    const now = new Date("2026-05-10T10:00:00.000Z");
    const expiredIso = new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000).toISOString();
    const recentIso = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000).toISOString();

    const oldImg = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0xaa, 0xbb]);
    const newImg = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x11, 0x22]);

    const oldId = db.run(
      `INSERT INTO moments (character_id, ja, zh, segments_json, image_blob, image_mime, place_id, liked, seen, created_at)
       VALUES ('mano', '31日前の投稿', '31天前的动态', '{}', ?, 'image/webp', NULL, 0, 1, ?)`,
      [oldImg, expiredIso],
    ).lastInsertRowid;
    db.run(
      `INSERT INTO moment_comments (moment_id, role, text, ja, zh, created_at)
       VALUES (?, 'user', '旧评论', NULL, NULL, ?)`,
      [oldId, expiredIso],
    );
    db.run(
      `INSERT INTO moment_comments (moment_id, role, text, ja, zh, created_at)
       VALUES (?, 'character', NULL, '古い返信', '旧回复', ?)`,
      [oldId, expiredIso],
    );
    // Also insert an orphan comment referencing a non-existent moment id.
    db.run(
      `INSERT INTO moment_comments (moment_id, role, text, ja, zh, created_at)
       VALUES (999999, 'user', '孤儿评论', NULL, NULL, ?)`,
      [expiredIso],
    );

    const recentId = db.run(
      `INSERT INTO moments (character_id, ja, zh, segments_json, image_blob, image_mime, place_id, liked, seen, created_at)
       VALUES ('hiori', '5日前の投稿', '5天前的动态', '{}', ?, 'image/webp', NULL, 1, 1, ?)`,
      [newImg, recentIso],
    ).lastInsertRowid;
    db.run(
      `INSERT INTO moment_comments (moment_id, role, text, ja, zh, created_at)
       VALUES (?, 'user', '新评论', NULL, NULL, ?)`,
      [recentId, recentIso],
    );

    const deletedCount = await pruneExpiredMoments(store, now);
    expect(deletedCount).toBe(1);

    // Physical SQLite rows verify 31-day-old moment (with image_blob), its comments, and orphan comment are gone.
    const remainingMoments = db.all<{ id: number; ja: string; image_blob: Uint8Array | null }>(
      `SELECT id, ja, image_blob FROM moments ORDER BY id ASC`,
    );
    expect(remainingMoments).toHaveLength(1);
    expect(Number(remainingMoments[0].id)).toBe(recentId);
    expect(remainingMoments[0].ja).toBe("5日前の投稿");
    expect(remainingMoments[0].image_blob).not.toBeNull();

    const remainingComments = db.all<{ moment_id: number; text: string | null }>(
      `SELECT moment_id, text FROM moment_comments ORDER BY id ASC`,
    );
    expect(remainingComments).toHaveLength(1);
    expect(Number(remainingComments[0].moment_id)).toBe(recentId);
    expect(remainingComments[0].text).toBe("新评论");

    // Second immediate prune finds nothing to delete.
    expect(await pruneExpiredMoments(store, now)).toBe(0);
  });

  it("triggers throttled background physical prune during listMoments", async () => {
    const db = store.getDatabase();
    const now = new Date("2026-05-10T10:00:00.000Z");
    const expiredIso = new Date(now.getTime() - 35 * 24 * 60 * 60 * 1000).toISOString();
    const recentIso = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000).toISOString();

    const oldId = db.run(
      `INSERT INTO moments (character_id, ja, zh, segments_json, image_blob, image_mime, place_id, liked, seen, created_at)
       VALUES ('mano', '期限切れ', '过期动态', '{}', ?, 'image/webp', NULL, 0, 1, ?)`,
      [new Uint8Array([1, 2, 3, 4]), expiredIso],
    ).lastInsertRowid;
    db.run(
      `INSERT INTO moment_comments (moment_id, role, text, ja, zh, created_at)
       VALUES (?, 'user', '过期评论', NULL, NULL, ?)`,
      [oldId, expiredIso],
    );
    const recentId = db.run(
      `INSERT INTO moments (character_id, ja, zh, segments_json, place_id, liked, seen, created_at)
       VALUES ('mano', '新しい', '新动态', '{}', NULL, 0, 1, ?)`,
      [recentIso],
    ).lastInsertRowid;

    const listed = await listMoments(store, { now, markSeen: false });
    expect(listed.moments.map((m) => m.id)).toEqual([recentId]);

    // Flush the store write queue so the background prune completes.
    await store.enqueueWrite(() => {});

    const momentIds = db
      .all<{ id: number }>(`SELECT id FROM moments ORDER BY id ASC`)
      .map((r) => Number(r.id));
    expect(momentIds).toEqual([recentId]);
    const oldComments = db.all<{ id: number }>(
      `SELECT id FROM moment_comments WHERE moment_id = ?`,
      [oldId],
    );
    expect(oldComments).toEqual([]);

    // Insert another expired row within the 10-minute throttle window: listMoments should NOT prune immediately.
    const secondOldId = db.run(
      `INSERT INTO moments (character_id, ja, zh, segments_json, place_id, liked, seen, created_at)
       VALUES ('mano', '期限切れ2', '过期动态2', '{}', NULL, 0, 1, ?)`,
      [expiredIso],
    ).lastInsertRowid;
    const withinThrottle = new Date(now.getTime() + 2 * 60 * 1000);
    await listMoments(store, { now: withinThrottle, markSeen: false });
    await store.enqueueWrite(() => {});
    expect(
      db.get<{ id: number }>(`SELECT id FROM moments WHERE id = ?`, [secondOldId]),
    ).not.toBeNull();

    // After 10 minutes pass, listMoments triggers background prune again and removes it.
    const afterThrottle = new Date(now.getTime() + 11 * 60 * 1000);
    await listMoments(store, { now: afterThrottle, markSeen: false });
    await store.enqueueWrite(() => {});
    expect(
      db.get<{ id: number }>(`SELECT id FROM moments WHERE id = ?`, [secondOldId]),
    ).toBeNull();
  });
});
