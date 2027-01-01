// Thin mobile i18n override over shared upstream `../frontend/src/i18n/zh.ts`.
//
// Reuses 2,590+ upstream copy entries directly by reference and accurately reflects mobile
// standalone-local + optional self-hosted dual-mode privacy, storage, and service behaviour
// (zero browser-only wording, zero inaccurate "deployer server / cloud backup / QWeather" claims).

import { zh } from "@/i18n/zh";

export type Messages = typeof zh;

type PrivacySection = Messages["privacy"]["sections"][number];

const MOBILE_PRIVACY_TEXT_OVERRIDES: Readonly<Record<string, string>> = {
  自带密钥:
    "你填写的 API key 只保存在当前设备的本应用中；纯本地模式下由设备直接请求你所选的服务商，不经过任何中间服务器；连接自托管服务器时随请求发给该服务器，只在处理期间留在内存里，不写入服务器数据库、日志或备份。",
  备份:
    "纯本地模式下，你的所有数据只保存在这台设备的本应用本地数据库中，不存在云端自动备份，请按需在「设置 → 数据包」中自行导出备份。连接自托管服务器时，备份策略以所连服务器为准。",
  语音服务:
    "通话时，你的声音会发给所选的语音识别服务（Soniox 或阿里云百炼）识别成文字（使用阿里云百炼 `qwen-audio-4-asr-streaming` 时，还会附带最近几个回合的对话内容以提高识别准确度），角色的回复会发给 Fish Audio 合成语音；朗读或念信时也会调用 Fish Audio。阿里云百炼不会用你的声音训练模型，但会按其服务条款在对应区域短暂保存。",
  天气服务:
    "纯本地模式下，东京和制作人所在城市的天气直接向 Open-Meteo 查询；用「用当前位置」查找城市时，仅将粗化至小数点后两位的近似坐标发给 BigDataCloud 识别城市名，并只保存该城市的代表中心近似坐标，绝不保存设备的精确位置。连接自托管服务器时，城市搜索与当地天气由所连服务器的和风天气（{qweather}）提供。",
};

function patchPrivacySection(section: PrivacySection): PrivacySection {
  let changed = false;
  const items = section.items.map((item) => {
    const overrideText = MOBILE_PRIVACY_TEXT_OVERRIDES[item.term];
    if (!overrideText) return item;
    changed = true;
    return { ...item, text: overrideText };
  });

  const notes = section.notes.map((note) => {
    if (note.includes("这个浏览器里的自带密钥")) {
      changed = true;
      return note.replace("这个浏览器里的自带密钥", "这台设备里的自带密钥");
    }
    return note;
  });

  if (!changed) return section;
  return { ...section, items, notes } as PrivacySection;
}

const mobilePrivacySections: Messages["privacy"]["sections"] =
  zh.privacy.sections.map(patchPrivacySection);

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
    summaries: {
      ...zh.settings.summaries,
      ownKeysNone: "未配置（按当前模式）",
    },
    call: {
      ...zh.settings.call,
      micUnnamed: "系统还没有允许本应用使用麦克风，因此看不到名称。",
      micDenied: "没有获得麦克风权限，请在系统设置中允许后重试",
    },
    ownKeys: {
      ...zh.settings.ownKeys,
      summary:
        "填入自己的 API key 后，对应服务直接使用你的额度，费用由你承担。密钥仅保存在当前设备的本应用中；换设备、卸载应用或清除应用数据后需要重新填写。",
      details: [
        "纯本地模式下，密钥直接用于从本设备请求你配置的服务商，不经过任何中间服务器。",
        "连接自托管服务器时，密钥仅随当次请求发送给所连服务器处理，不写入服务器数据库。",
        "自带的密钥调用失败时，这一轮会失败并提示是哪一项出了问题；自带生图失败时对话照常进行，只是照片未发出。",
        "界面上只显示密钥的末 4 位。",
      ],
      notSet: "未填写",
      cannotKeep:
        "当前设备无法保存自带密钥，请检查系统存储空间或钥匙串权限后重试。",
    },
    signOut: {
      ...zh.settings.signOut,
      everywhereHint:
        "你在所有设备上都会退出登录。这台设备里的当前账号自带密钥会一并清除；其他设备上的自带密钥不会被清除，需要在那几台设备上自己删除。",
    },
    deleteAccount: {
      ...zh.settings.deleteAccount,
      confirmHint:
        "彻底删除你的记忆、对话、照片、制作人档案、好感度、礼物、日程、周期、来信与朋友圈等全部数据，无法恢复。纯本地模式下会立即从本机彻底清空（本机无云端备份，请先导出数据包）；连接自托管服务器时还会退出所有设备登录并按所连服务器规则清除备份副本。",
    },
  },
  privacy: {
    ...zh.privacy,
    sections: mobilePrivacySections,
  },
};

export const copy: Messages = mobileMessages;
