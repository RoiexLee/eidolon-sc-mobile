import { LegalFooter } from "@/components/LegalFooter";
import { PageShell } from "@/components/app/PageShell";
import { SubpageHeader } from "@/components/app/SubpageHeader";
import { SettingsRow } from "@/components/settings/SettingsRow";
import { Button } from "@/components/ui/button";
import { copy } from "@/i18n";
import { REPOSITORY_URL } from "@/lib/repository";
import { ExternalLinkIcon } from "@/theme/icons";

export const MOBILE_REPOSITORY_URL = "https://github.com/RoiexLee/eidolon-sc-mobile";
export const MOBILE_ABOUT_PATH = "/about/mobile";

const t = copy.settings.about;

/**
 * 移动端「设置 → 关于」：按对称结构从上到下依次展示原版与移动端入口及法律条款。
 */
export function MobileAboutSettings() {
  return (
    <div className="flex flex-col">
      <ul className="-mx-4">
        <li>
          <SettingsRow href="/about" label={t.site} chevron="always" />
        </li>
        <li>
          <SettingsRow href={REPOSITORY_URL} label="GitHub 仓库（原版）" isExternal />
        </li>
        <li>
          <SettingsRow href={MOBILE_ABOUT_PATH} label="关于 Eidolon-SC-Mobile" chevron="always" />
        </li>
        <li>
          <SettingsRow href={MOBILE_REPOSITORY_URL} label="GitHub 仓库（移动端）" isExternal />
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

/** `/about`：原版「关于 Eidolon-SC」介绍页。 */
export function UpstreamAboutPage() {
  return (
    <PageShell
      header={<SubpageHeader title={t.site} backHref="/settings/about" />}
      footer={<LegalFooter />}
    >
      <div className="flex flex-col gap-5">
        <section className="flex flex-col gap-2">
          <h2 className="text-list-title">{copy.app.name}</h2>
          <p className="text-body text-muted-foreground">{copy.app.description}</p>
          <p className="text-body text-foreground/90">
            让你以 283 事务所制作人的身份，和《偶像大师 闪耀色彩》原作中的 28 位偶像以及事务员七草はづき打字聊天或实时语音通话。她们用自己的声音说日语、附中文字幕，在跨角色之间共享记忆，并可在导入剧情库后回忆自己亲身经历过的原作剧情。
          </p>
        </section>

        <section className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            nativeButton={false}
            render={<a href={REPOSITORY_URL} target="_blank" rel="noopener noreferrer" />}
          >
            GitHub 仓库（原版）
            <ExternalLinkIcon data-icon="inline-end" aria-hidden />
          </Button>
        </section>
      </div>
    </PageShell>
  );
}

/** `/about/mobile`：移动端「关于 Eidolon-SC-Mobile」介绍页。 */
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
            基于原版 Eidolon-SC 封装的跨平台移动端（支持 iOS 与 Android），沿用原版界面、角色人设与全部核心玩法，并补充了纯本地无服务器独立运行能力。
          </p>
        </section>

        <section className="flex flex-col gap-2">
          <h3 className="text-base font-medium">移动端特性</h3>
          <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm text-muted-foreground">
            <li>支持纯本地无服务器独立运行：填入自带密钥即可开箱体验文字对话、实时语音通话、生图、来信、朋友圈、日程、周期与 VA-283 酒吧。</li>
            <li>支持将 Spine 立绘、酒吧与信件音频及原作剧情库以本地素材包导入手机完全离线使用，也可搭配外部静态资源源或随时切换连接自托管服务器。</li>
            <li>支持本地定时离线提醒（兼容 SideStore 免费个人证书，无额外推送权限依赖）。</li>
          </ul>
        </section>

        <section className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            nativeButton={false}
            render={<a href={MOBILE_REPOSITORY_URL} target="_blank" rel="noopener noreferrer" />}
          >
            GitHub 仓库（移动端）
            <ExternalLinkIcon data-icon="inline-end" aria-hidden />
          </Button>
          <Button
            variant="ghost"
            nativeButton={false}
            render={<a href={REPOSITORY_URL} target="_blank" rel="noopener noreferrer" />}
          >
            GitHub 仓库（原版）
            <ExternalLinkIcon data-icon="inline-end" aria-hidden />
          </Button>
        </section>
      </div>
    </PageShell>
  );
}
