import { describe, expect, it } from "vitest";

import { zh } from "@/i18n/zh";
import { mobileMessages } from "@mobile/i18n/override";

describe("mobileMessages i18n override", () => {
  it("replaces browser-specific permission and storage copy without copying unrelated sections", () => {
    expect(mobileMessages.call.endings.mic_denied.body).not.toContain("浏览器");
    expect(mobileMessages.call.endings.mic_denied.body).not.toContain("地址栏");
    expect(mobileMessages.settings.call.micUnnamed).not.toContain("浏览器");
    expect(mobileMessages.settings.call.micDenied).not.toContain("浏览器");
    expect(mobileMessages.settings.ownKeys.summary).not.toContain("浏览器");
    expect(mobileMessages.settings.ownKeys.cannotKeep).not.toContain("浏览器");
    expect(mobileMessages.settings.signOut.everywhereHint).not.toContain("浏览器");
    expect(mobileMessages.settings.deleteAccount.confirmHint).not.toContain("浏览器");

    // Unrelated subtrees are reused directly by reference (zero duplication).
    expect(mobileMessages.app).toBe(zh.app);
    expect(mobileMessages.bar).toBe(zh.bar);
    expect(mobileMessages.terms).toBe(zh.terms);
    expect(mobileMessages.play).toBe(zh.play);
  });

  it("removes browser wording from privacy sections while preserving links metadata", () => {
    for (const section of mobileMessages.privacy.sections) {
      for (const item of section.items) {
        expect(item.text).not.toContain("浏览器");
      }
      for (const note of section.notes) {
        expect(note).not.toContain("浏览器");
      }
    }

    const thirdPartySection = mobileMessages.privacy.sections.find(
      (s) => s.title === "这些数据会交给哪些第三方处理",
    );
    const weatherItem = thirdPartySection?.items.find((i) => i.term === "天气服务");
    expect(weatherItem).toBeDefined();
    expect(weatherItem && "links" in weatherItem ? weatherItem.links?.qweather.href : undefined).toBe(
      "https://www.qweather.com",
    );
  });
});
