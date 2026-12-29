// Thin mobile i18n override over shared upstream `../frontend/src/i18n/zh.ts`.
//
// Reuses 2,590+ upstream copy entries directly by reference and replaces only the ~10 strings
// that mention desktop browser concepts ("浏览器地址栏权限设置" / "这个浏览器").

import type { Messages } from "@/i18n";
import { zh } from "@/i18n/zh";

const MOBILE_PRIVACY_TEXT_OVERRIDES: Readonly<Record<string, string>> = {
  自带密钥:
    "如果你填了自己的 API key，它只加密保存在你的这台设备里，我们不保存；每次回合、通话、朗读或光顾酒吧时随请求发给服务器，只在处理期间（光顾是到这次光顾结束）留在内存里，不写入数据库、日志或备份。",
  天气服务:
    "打字、通话和搭话时，服务器会向 Open-Meteo 查东京的天气。你在制作人档案里设了所在城市时，还会把这个城市的大致坐标发给{qweather}（天气服务由和风天气驱动），查当地的天气和预警。搜索城市时，你输入的城市名会发给和风天气；用「用当前位置」时，设备给出的坐标会发给和风天气，找出离你最近的城市，坐标本身不保存。",
};

type PrivacySection = Messages["privacy"]["sections"][number];

function patchPrivacySection(section: PrivacySection): PrivacySection {
  const items = [...section.items];
  const hasItemOverride = items.some((item) => item.term in MOBILE_PRIVACY_TEXT_OVERRIDES);
  const hasNoteOverride = section.notes.some((note) => note.includes("这个浏览器里的自带密钥"));
  if (!hasItemOverride && !hasNoteOverride) return section;

  const nextNotes = hasNoteOverride
    ? section.notes.map((note) => note.replace("这个浏览器里的自带密钥", "这台设备里的自带密钥"))
    : section.notes;

  if (!hasItemOverride) {
    return { ...section, notes: nextNotes };
  }

  const nextItems = items.map((item) => {
    const overrideText = MOBILE_PRIVACY_TEXT_OVERRIDES[item.term];
    return overrideText ? { ...item, text: overrideText } : item;
  });

  return { ...section, items: nextItems, notes: nextNotes } as PrivacySection;
}

const mobilePrivacySections: Messages["privacy"]["sections"] = zh.privacy.sections.map(patchPrivacySection);

export const mobileMessages: Messages = {
  ...zh,
  call: {
    ...zh.call,
    endings: {
      ...zh.call.endings,
      mic_denied: {
        ...zh.call.endings.mic_denied,
        body: "系统还没有允许本应用使用麦克风，或者找不到麦克风。请在系统设置中允许麦克风权限，然后重拨。",
      },
    },
  },
  settings: {
    ...zh.settings,
    call: {
      ...zh.settings.call,
      micUnnamed: "系统还没有允许本应用使用麦克风，因此看不到名称。",
      micDenied: "没有获得麦克风权限，请在系统设置中允许后重试",
    },
    ownKeys: {
      ...zh.settings.ownKeys,
      summary:
        "填了自己的 API key，这一项服务就改用你的额度，费用由你承担。密钥只加密保存在这台设备的本应用里，换设备、卸载应用或清除应用数据后要重新填写。",
      cannotKeep:
        "当前设备无法保存自带密钥，请检查系统存储空间或钥匙串权限后重试。",
    },
    signOut: {
      ...zh.settings.signOut,
      everywhereHint:
        "你在所有设备上都会退出登录。这台设备里的自带密钥会一并清除；其他设备上的自带密钥不会被清除，需要在那几台设备上自己删除。",
    },
    deleteAccount: {
      ...zh.settings.deleteAccount,
      confirmHint:
        "彻底删除你的记忆、对话、制作人档案、登录方式、登录状态和限额的计数，无法恢复，这台设备里的自带密钥也一并清除；每天的加密备份里的副本最多 30 天后清除。运行记录会保留到期满 90 天，但不再关联到你。所有设备都会退出登录；之后再用同一种登录方式登录，会是一位全新的用户。",
    },
  },
  privacy: {
    ...zh.privacy,
    sections: mobilePrivacySections,
  },
};
