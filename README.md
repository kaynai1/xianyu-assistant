# 咸鱼助手（xianyu-assistant）

> 闲鱼多账号聚合运营桌面软件（Windows，便携免安装，无需 Docker）。
> 基于开源项目 [FishAgent](https://github.com/chemmhi/FishAgent) 二次开发，遵循 AGPL-3.0-only 协议。

把多个闲鱼账号集中到一个本地桌面软件里：统一看账号状态、在线聊天、发布商品（可一次勾选多个账号同步发布）、商品管理（下架 / 删除 / 编辑 / 下架重发）、卡券与订单管理、AI 自动回复与卡密自动发货。

## 桌面端新增特性（相对上游 FishAgent）

- **Windows 便携桌面版**：Electron 外壳自动拉起本地 PostgreSQL / Redis / S3 网关 / API / Worker，数据保存在软件目录 `data/` 中，免 Docker。
- **账号凭据持久化 + 本地管理员记住密码**：密码用 Electron `safeStorage`（Windows DPAPI）加密保存。
- **品牌与界面**：无边框窗口 + 自定义标题栏、浅紫渐变玻璃风界面、新 logo、首页日期与时段问候（如「夜深了，xxx」）。
- **系统托盘**：关闭窗口隐藏到托盘继续后台运行，右键托盘可退出。
- **新消息提醒**：任意账号收到买家消息时，右下角 Windows 通知（买家名 + 预览）并播放「叮咚」提示音。
- **多账号商品视图**：商品页可按账号/全部账号查看。
- **跨账号发布/操作**：发布商品时可勾选其他账号同步发布；「编辑」调用闲鱼网页端编辑接口；「重发更新」下架旧品并重新发布（商品编号会变化，需二次确认）。
- **应用内检测更新**：国内优先走 jsDelivr CDN，失败自动切换多个 GitHub 加速线路，下载后校验 sha256 并自动重启安装。

## 目录结构

```
apps/api/         后端 API + Worker（Node.js / TypeScript，Fastify 风格原生 http 服务）
apps/web/         管理控制台前端（React 19 + Vite）
desktop-shell/    Electron 桌面外壳：main.js（服务编排/托盘/更新器）、preload.js
gateway/          本地 Go 网关：静态前端托管 + API 反向代理 + 本地 S3 对象存储
updater/          更新应用脚本 apply-update.mjs（退出后替换文件并重启）
scripts/          release-package.mjs 生成增量更新包与 updates/update.json
assets/           应用图标与新 logo（icon.ico / icon.png / brand/agent-fish.svg）
updates/          更新清单 update.json 与更新包（通过 jsDelivr / GitHub 分发）
```

## 桌面外壳如何运行

`desktop-shell/main.js` 在启动时依次拉起 `resources/rt/` 下的本地运行时：

| 组件 | 说明 |
| --- | --- |
| `pgsql/` | PostgreSQL 17 便携版（EDB binaries），数据在 `data/pgdata` |
| `redis/` | Redis Windows 构建（msys2），端口 56379 |
| `chrome/` | Chrome for Testing，用于扫码登录与风控验证 |
| `gateway/gateway.exe` | `gateway/main.go` 编译产物：端口 28765 前端+API 代理、28767 本地 S3 |
| `node/node.exe` | Node.js 24 运行时 |
| `api/` | `apps/api` 的构建产物 `dist/`、`migrations/`、`scripts/migrate.mjs` 与生产依赖 |
| `web/` | `apps/web/dist` 构建产物 |
| `updater/` | 更新应用脚本 |

端口固定为：Web 28765、API 28766、S3 28767、PostgreSQL 55432、Redis 56379（均只监听 127.0.0.1）。
更新源可通过 `data/update-config.json` 覆盖：`{ "repo": "owner/repo", "branch": "main", "manifestUrls": ["..."], "mirrors": ["https://your-oss.example.com/updates/{file}"] }`。

## 从源码构建

环境：Windows 10/11 x64、Node.js 24（`>=24.12 <25`）、npm 11、Go 1.22+。

```powershell
# 1) 安装依赖并构建前后端
npm ci
npm run build:api
npm run build:web

# 2) 编译本地网关
cd gateway; go build -o gateway.exe .; cd ..

# 3) 准备 runtime（可按桌面外壳说明下载对应便携组件）
#    pgsql/  redis/  chrome/  node/node.exe  api/(dist、migrations、scripts、生产 node_modules)
#    web/(= apps/web/dist)  gateway/gateway.exe  updater/apply-update.mjs  icon.ico  icon.png

# 4) 打包 Electron 外壳
cd desktop-shell
npm install
npx electron-packager . FishAgent --platform=win32 --arch=x64 --out=../out --overwrite `
  --extra-resource=../runtime --asar --prune=true
```

产物 `out/FishAgent-win32-x64/FishAgent.exe` 即为「咸鱼助手」，数据目录为 exe 同级的 `data/`。

## 发布更新

1. 修改 `desktop-shell/package.json` 的 `version`（例如 `1.1.1`）。
2. 重新构建并安装新版本到 `D:\FishAgent`（覆盖 `resources/` 与 `app.asar`）。
3. 运行 `node scripts/release-package.mjs D:/FishAgent [更新说明.txt]`，会在 `updates/` 生成
   `xianyu-assistant-update-<version>.zip` 与 `update.json`（含版本、大小、sha256、说明）。
4. 提交并推送仓库（或发 Release 并上传这两个文件），并刷新 jsDelivr 缓存：
   `https://purge.jsdelivr.net/gh/kaynai1/xianyu-assistant@main/updates/update.json` 与对应 zip 地址各访问一次（或等待缓存自然过期）。
5. 用户打开软件左下角「检测更新」→「立即下载更新」→「重启并安装更新」即可。

更新包只包含 `app.asar`、`web/`、`api/dist/`、`api/migrations/`、`updater/`，通常在 20MB 以内，可直接走 jsDelivr CDN（`cdn.jsdelivr.net` / `fastly.jsdelivr.net` / `gcore.jsdelivr.net`），失败时自动回退到 `ghfast.top`、`gh-proxy.com`、`ghproxy.net` 及 GitHub 直连。若以后新增了 npm 依赖，需要重新分发完整 runtime 或把新增的 `node_modules` 一并纳入更新包。

## 免责声明

本项目为非官方社区项目，与闲鱼、阿里巴巴及其关联公司无任何隶属或合作关系。自动化操作闲鱼账号可能违反平台规则并带来风控、限流或封号风险，请自行评估并承担使用风险，仅用于学习与研究。
