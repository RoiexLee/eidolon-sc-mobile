import { LegalFooter } from "@/components/LegalFooter";
import { PageShell } from "@/components/app/PageShell";
import { SubpageHeader } from "@/components/app/SubpageHeader";
import { SettingsRow } from "@/components/settings/SettingsRow";
import { Button } from "@/components/ui/button";
import { copy } from "@/i18n";
import { REPOSITORY_URL } from "@/lib/repository";
import { ExternalLinkIcon } from "@/theme/icons";

export const MOBILE_REPOSITORY_URL = "https://github.com/RoiexLee/eidolon-sc-mobile";

const t = copy.settings.about;

/**
 * 移动端「设置 → 关于」：保留原版上游仓库与法律条款入口，将介绍入口改为「关于 Eidolon-SC-Mobile」，
 * 并在下方补充移动端 GitHub 仓库链接。
 */
export function MobileAboutSettings() {
  return (
    <div className="flex flex-col">
      <ul className="-mx-4">
        <li>
          <SettingsRow href="/about" label="关于 Eidolon-SC-Mobile" chevron="always" />
        </li>
        <li>
          <SettingsRow href={MOBILE_REPOSITORY_URL} label="GitHub 仓库（移动端）" isExternal />
        </li>
        <li>
          <SettingsRow href={REPOSITORY_URL} label="GitHub 仓库（原版）" isExternal />
        </li>
        <li>
          <SettingsRow href="/privacy" label={t.privacy} chevron="always" />
        </li>
        <li>
          <SettingsRow href="/terms" label={t.terms} chevron="always" />
        </li>
      </ul>
      <p className="py-4 text-meta text-muted-foreground">{t.disclaimer}</p>
    </div>
  );
}

/**
 * `/about` 介绍子页：参考原版「关于 Eidolon-SC」介绍内容，说明本应用为基于原版封装的跨平台纯本地移动端。
 */
export function MobileAboutPage() {
  return (
    <PageShell
      header={<SubpageHeader title="关于 Eidolon-SC-Mobile" backHref="/settings/about" />}
      footer={<LegalFooter />}
    >
      <div className="flex flex-col gap-5">
        <section className="flex flex-col gap-2">
          <h2 className="text-list-title">Eidolon-SC-Mobile</h2>
          <p className="text-body text-muted-foreground">{copy.app.description}</p>
          <p className="text-body text-foreground/90">
            和《偶像大师 闪耀色彩》283 事务所的 28 位偶像与事务员七草はづき实时打字对话或语音通话。她们用自己的声音说日语、附中文字幕，在对话中跨角色记住你说过的事，并可在导入原作剧情库后回忆自己亲身经历过的正式剧情。
          </p>
        </section>

        <section className="flex flex-col gap-2">
          <h3 className="text-base font-medium">移动端特性</h3>
          <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm text-muted-foreground">
            <li>支持纯本地无服务器独立运行：只需在设置中填入自带密钥即可开箱对话、语音通话、生图、写信、朋友圈、日程、周期与 VA-283 酒吧。</li>
            <li>支持将 Spine 立绘、酒吧与信件音频及原作剧情库以本地素材包导入手机完全离线使用，也可搭配外部静态资源源或随时切换连接自托管服务器。</li>
            <li>界面与核心玩法严格沿用原版设计，兼容 iOS（SideStore 侧载）与 Android 客户端。</li>
          </ul>
        </section>

        <section className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            nativeButton={false}
            render={<a href={MOBILE_REPOSITORY_URL} target="_blank" rel="noopener noreferrer" />}
          >
            移动端 GitHub 仓库
            <ExternalLinkIcon data-icon="inline-end" aria-hidden />
          </Button>
          <Button
            variant="ghost"
            nativeButton={false}
            render={<a href={REPOSITORY_URL} target="_blank" rel="noopener noreferrer" />}
          >
            原版 Eidolon-SC 仓库
            <ExternalLinkIcon data-icon="inline-end" aria-hidden />
          </Button>
        </section>
      </div>
    </PageShell>
  );
}
