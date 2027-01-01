# Eidolon-SC Mobile

基于 [Sallyn0225/eidolon-sc](https://github.com/Sallyn0225/eidolon-sc) 封装的跨平台（iOS / Android）纯本地优先移动端客户端。

- **零服务器开箱即用**：内置全部 29 位角色人设、世界观、关系网、内置轻量化头像与背景，以及本地 SQLite 存储与对话引擎；在「设置 → 自带密钥」填入自己的 API Key 即可独立使用文字聊天、语音通话、生图、跨角色共享记忆、好感度与礼物、日程、周期、VA-283 酒吧、搭话、来信与朋友圈。
- **随时切换自托管服务器**：在「设置 → 登录与数据」中可随时切换为连接自托管 Eidolon-SC 服务端。
- **原版优先、最小兼容扩展**：移动端代码与配置收口于 `mobile/` 目录；仅在早期基础层对 `backend/`（移动端 Bearer/PKCE 鉴权与私密媒体请求头）和 `frontend/`（`Authorization` 透传与 `apiTransport` 接口抽离）做了最小兼容层扩展，后续日常功能均只在 `mobile/` 开发，便于低冲突同步上游更新。

---

## 目录结构

```text
mobile/
├── app/                     # Expo Router 入口（全屏 WebView 容器 + 通知与生命周期）
├── src/
│   ├── adapters/            # 原生硬件适配（AEC 语音通话、朗读、本地素材包、Notifee 定时通知）
│   ├── bridge/              # WebView ↔ React Native 双向通信协议与宿主
│   ├── engine/              # 纯本地对话、记忆/剧情检索、玩法、酒吧、信件、朋友圈、TTS/STT 引擎
│   └── runtime/             # 引擎容器与安全密钥存储
├── web-shell/               # 内嵌上游 React UI 的 Vite 单文件壳与桌面预览中间件
└── scripts/
    ├── bundle-public-assets.mjs   # 编译 29 位角色公开配置与轻量化资源
    ├── embed-web-shell.mjs        # 将前端壳打包内嵌进移动端
    └── pack-local-assets.mjs      # 打包离线 Spine 立绘、酒吧/信件音频与只读原作剧情库
```

---

## 日常开发与快速预览

### 1. 电脑浏览器 390×844 快速预览（无需编译原生包）

```powershell
cd mobile
npm ci
npm --prefix web-shell ci
npm run build:assets

# 启动桌面热预览（国内环境如需代理可先设置 HTTP_PROXY/HTTPS_PROXY）
cd web-shell
npx vite --host 0.0.0.0 --port 5183 --strictPort
```

打开 `http://localhost:5183/` 即可直接完整体验（含本地 SQLite、自带密钥、流式语音通话与素材包导入）。

### 2. 手机开发壳（Dev Client）扫码热更新

首次通过 GitHub Actions 的 **Mobile Dev Client** 工作流编译并安装一次开发壳到手机（iOS 用 SideStore 侧载，Android 直接装 APK）；只要 `mobile/package.json` 中的原生依赖没有变更，后续改 JS / TS / UI 均无需重编安装包：

```powershell
cd mobile
npm run build:assets
npm run build:web
npx expo start --dev-client
```

确保手机与电脑处于同一局域网 / 热点或 Tailscale 下，在开发壳内扫码即可实时加载最新代码测试原生硬件 AEC 通话、本地素材导入和切后台定时通知。

### 升级说明

首次打开会将本地数据库升级到 v6，清理已删除对话的残留数据，旧城市坐标保留一位小数。旧版移动端 FORMAT 5 备份中误命名为 WebP 的 PNG/JPEG 将在本地导入时转换。照片无法转换或数据包超过 200 MiB 时请检查提示，可取消勾选照片单独备份其他数据。

自托管的自带密钥按服务器和账号分别保存。旧版 WebView 中没有服务器归属的密钥不会自动转移，请在对应服务器重新录入。纯本地密钥不受影响。更新代码后请在 `mobile/` 下执行 `npm ci` 以安装图片编解码依赖及补丁。

### 3. 构建正式安装包（iOS 未签名 IPA / Android APK）

通过 GitHub Actions 的 **Mobile Release** 工作流手动触发（或推送 `mobile-v*` 标签），自动产出：
- Android 正式版 `arm64-v8a` APK
- iOS 未签名 IPA（兼容 SideStore 个人免费 Apple ID 证书，零 APNs 权限依赖）与 SideStore Source JSON

#### 启用 Android 正式签名（强烈推荐用于正式发布与覆盖升级）

仓库中不保存任何签名私钥。生成本地 Upload Keystore（切勿提交到 Git）：

```sh
keytool -genkeypair -v -keystore release.keystore -alias eidolon -keyalg RSA -keysize 2048 -validity 10000
base64 -w 0 release.keystore
```

随后在仓库 **Settings → Secrets and variables → Actions** 配置以下 4 个 Secrets：
- `ANDROID_KEYSTORE_BASE64`：`release.keystore` 的 Base64 编码内容
- `ANDROID_KEYSTORE_PASSWORD`：Keystore 密码
- `ANDROID_KEY_ALIAS`：密钥别名（如 `eidolon`）
- `ANDROID_KEY_PASSWORD`：私钥密码

标签触发和默认手动构建均要求 4 个 Secrets 完整配置，出包后校验 APK 证书指纹。仅手动取消 `require_release_signing` 且密钥不全时允许调试签名，此时仅保留 Actions 工件，整次运行不发布 GitHub Release。旧版调试签名 APK 无法由不同证书签名的 APK 覆盖安装，请先导出备份并验证能恢复，再考虑卸载。

---

## 本地离线素材包与原作剧情库

受版权限制，Spine 立绘、VA-283 酒吧音频、信件配乐和原作剧情文本不随代码仓库分发。使用电脑端脚本可将你本地的素材打包，并在 App 的 **设置 → 素材与剧情** 中一键导入离线使用：

```powershell
cd mobile

# 1）打包全部 28 位角色 Spine 立绘（或加 --characters mano,rinze 精选导出）
node scripts/pack-local-assets.mjs `
  --stand D:\project\eidolon-sc\corpus\stand `
  --out D:\agent\eidolon-packs\eidolon-stand-all.zip

# 2）打包 VA-283 酒吧与信件配乐（加 --transcode-m4a 自动附带 iOS 硬件解码 .m4a）
node scripts/pack-local-assets.mjs `
  --audio <你的静态资源根目录> `
  --transcode-m4a `
  --out D:\agent\eidolon-packs\eidolon-audio-pack.zip

# 3）从原版同步完成的 eidolon.db 导出只读剧情库（不加 --strip-vectors 保留原版向量用于混合检索）
node scripts/pack-local-assets.mjs `
  --stories-db D:\project\eidolon-sc\backend\data\eidolon.db `
  --out D:\agent\eidolon-packs\eidolon-stories-full.sqlite
```

导入方式（进入 **设置 → 素材与剧情**）：
- **本机选择文件导入**：电脑预览走分片上传；iOS / Android 真机直接调用系统文件选择器就地流式解压，导入 1 GB 级全量包内存占用低于 30 MB。
- **局域网 / 直链下载并离线安装**：在电脑存放包的目录运行 `npx http-server . -p 8080`，在手机 App 填入 `http://<电脑IP>:8080/<文件名>` 直接下载落盘。
- 也可在下方填写 **外部静态资源源 URL** 与本地包互补（已导入本地包的角色立绘与音频会优先走本地离线文件）。

---

## 同步上游更新

因为移动端日常功能均收口于 `mobile/`（仅早期基础层在 `backend/` 与 `frontend/` 保留极少量兼容扩展），跟进原版 `Sallyn0225/eidolon-sc` 更新只需：

```sh
git fetch upstream
git merge upstream/main
cd mobile
npm run build:assets && npm run build:web
npm run typecheck && npm --prefix web-shell run typecheck
npm test && npm run test:upstream
```
