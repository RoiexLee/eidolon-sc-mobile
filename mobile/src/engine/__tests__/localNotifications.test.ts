import { describe, expect, it } from "vitest";

import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import {
  DEFAULT_MIN_LEAD_MS,
  MIN_NOTIFICATION_GAP_MS,
  planLocalNotificationTriggers,
  resolveRespectfulFireTimeMs,
} from "@mobile/engine/notifications/localScheduler";
import { setReachOutsEnabled } from "@mobile/engine/reachOuts/reachOuts";

describe("localScheduler respectful offline trigger planning", () => {
  it("keeps daytime triggers near lead time and defers quiet-hours (22:00–08:00) to next morning 08:00–10:00", () => {
    // 14:00 Asia/Shanghai (daytime)
    const daytime = new Date("2026-05-10T06:00:00.000Z");
    const dayFire = resolveRespectfulFireTimeMs(daytime, "Asia/Shanghai", "seed-day");
    expect(dayFire).toBe(daytime.getTime() + DEFAULT_MIN_LEAD_MS);

    // 23:30 Asia/Shanghai (quiet hours) -> must shift to 2026-05-11 08:00..10:00 Asia/Shanghai (00:00..02:00Z)
    const night = new Date("2026-05-10T15:30:00.000Z");
    const nightFire = resolveRespectfulFireTimeMs(night, "Asia/Shanghai", "seed-night");
    const morningStart = Date.parse("2026-05-11T00:00:00.000Z");
    const morningEnd = Date.parse("2026-05-11T02:00:00.000Z");
    expect(nightFire).toBeGreaterThanOrEqual(morningStart);
    expect(nightFire).toBeLessThanOrEqual(morningEnd);
  });

  it("plans capped deduplicated triggers for unseen reach-outs and unread letters, respecting toggles", async () => {
    const db = openNodeSqlite(":memory:");
    const store = new LocalStore(db);

    try {
      await store.saveProfile({
        form_of_address: "制作人",
        gender: null,
        timezone: "Asia/Shanghai",
        birthday: null,
        city: null,
      });

      const convMano = await store.createConversation("mano");
      const convRinze = await store.createConversation("rinze");
      const now = new Date("2026-05-10T04:00:00.000Z"); // 12:00 Asia/Shanghai

      // Insert two unseen reach-outs (one for mano, one for rinze) and one unread letter for hiori.
      db.run(
        `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at)
         VALUES (?, ?, ?, ?, '[]', NULL, 0, ?)`,
        [convMano.id, "mano", "こんにちは！", "制作人，今天天气真好呢！", "2026-05-10T03:50:00.000Z"],
      );
      db.run(
        `INSERT INTO reach_outs (conversation_id, character_id, ja, zh, segments_json, raw_content, seen, created_at)
         VALUES (?, ?, ?, ?, '[]', NULL, 0, ?)`,
        [convRinze.id, "rinze", "あの……", "那个……制作人大人，凛世折了一只千纸鹤。", "2026-05-10T03:55:00.000Z"],
      );
      db.run(
        `INSERT INTO letters (character_id, occasions_json, day, written_at, salutation, paragraphs_json, read_at, popped_at)
         VALUES (?, '["close"]', '2026-05-10', '2026-05-10T03:00:00.000Z', 'プロデューサーへ', '[{"ja":"ありがとう","zh":"谢谢你"}]', NULL, NULL)`,
        ["hiori"],
      );

      // Reach-outs enabled -> capped at 2 items with >= 90 min spacing.
      await setReachOutsEnabled(store, true);
      const plansOn = planLocalNotificationTriggers(store, { now });
      expect(plansOn).toHaveLength(2);
      expect(plansOn[0].kind).toBe("reach_out");
      expect(plansOn[0].characterId).toBe("rinze");
      expect(plansOn[0].route).toBe("/conversation/rinze");
      expect(plansOn[1].characterId).toBe("mano");
      expect(plansOn[1].fireAtMs - plansOn[0].fireAtMs).toBeGreaterThanOrEqual(
        MIN_NOTIFICATION_GAP_MS,
      );

      // Disabling reach-outs removes all reach-out triggers and leaves only unread letter.
      await setReachOutsEnabled(store, false);
      const plansOff = planLocalNotificationTriggers(store, { now });
      expect(plansOff).toHaveLength(1);
      expect(plansOff[0].kind).toBe("letter");
      expect(plansOff[0].characterId).toBe("hiori");
      expect(plansOff[0].route).toBe("/conversation/hiori");
    } finally {
      await store.close();
    }
  });
});
