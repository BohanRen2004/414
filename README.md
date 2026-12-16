# 4A4 · 四人两队扑克

四人 2 对 2 的扑克牌游戏：网页版和微信小游戏版都能和 AI 对战，也能开房间和朋友联机（同一个房间里网页玩家和小游戏玩家可以一起打）。规则核心、基础 AI 和控制器是纯 TypeScript，各个前端共用。

## 本地运行

要求 Node.js 20.19+。

```bash
npm install
npm run dev:web
```

Vite 会输出本地地址。也可以生成静态网页并本地预览：

```bash
npm run build:web
npm run preview:web
```

## 放到网站上（GitHub Pages）

仓库自带 `.github/workflows/pages.yml`：每次推送到 `main` 会先跑 `npm run verify`，再把网页版发布到 GitHub Pages。只需要做一次设置：

1. 在 GitHub 仓库页面打开 **Settings → Pages**。
2. **Source** 选 **GitHub Actions**。
3. 把代码合并到 `main`（或在 Actions 页面手动运行 “Deploy web version”）。几分钟后网址是 `https://<你的用户名>.github.io/<仓库名>/`。

网页是纯静态文件（`npm run build:web` 生成在 `dist/web`），也可以传到 Cloudflare Pages、Vercel、Netlify 或自己的服务器。国内访问 GitHub Pages 可能较慢；用国内服务器加自己的域名需要先备案。

## 网页联机（微信云开发）

网页版和小游戏共用同一个微信云开发环境和同一个 `room` 云函数，房间是通的：网页玩家点「创建房间」，把邀请链接发给朋友，朋友用浏览器打开就进房间；小游戏玩家也能输房间号加入。网页不需要微信登录（云开发的「未登录模式」），每个浏览器自己生成一个随机密钥存在本地，云函数只认这个密钥的哈希，别人冒充不了你的座位。

前提：已经按 [minigame/README.md](minigame/README.md) 开通云开发、部署过 `room` 云函数。然后做一次：

1. **重新部署云函数**：`npm run build:minigame`，在微信开发者工具里右键 `cloudfunctions/room` →「上传并部署：云端安装依赖」（新版本才认网页玩家）。
2. **开启未登录访问**：云开发控制台 →「设置」→「权限设置」，打开「未登录用户访问」（各版本控制台的叫法略有不同）。
3. **只放开 room 云函数**：云开发控制台 →「云函数」→「权限设置 / 安全规则」，改成：
   ```json
   { "*": { "invoke": "auth != null" }, "room": { "invoke": true } }
   ```
   数据库权限保持不变：`rooms`「所有用户不可读写」，`inbox`「仅创建者可读写」。网页只调云函数，不直接读数据库。
4. **告诉网页用哪个环境**：在 GitHub 仓库 **Settings → Secrets and variables → Actions → Variables** 新建两个变量 `WX_APPID`（小游戏 AppID）和 `WX_ENV`（云开发环境 ID），再重新发布网页。也可以直接填进 `web/src/cloud-transport.ts` 的 `WEB_CLOUD`。这两个值会出现在网页代码里，不是密码。
5. 如果控制台有「Web 安全域名 / 安全来源」之类的设置，把网页的域名（例如 `<你的用户名>.github.io`）加进去。

没填环境时网页不显示联机入口，单机照常玩。

说明和排查：
- 网页没有实时推送，房间里每 1.5 秒问一次云函数（一个网页玩家一小时最多约 2400 次调用），注意套餐的调用次数。结算画面改成 3 秒一次；页面切到后台时不问，切回来马上补一次。
- 点「创建房间」提示「连不上联机服务器」：打开浏览器控制台看报错。若提到 `cloudbase_auth`，按微信文档「Web 端支持」新建一个只返回 `{ errCode: 0 }` 的 `cloudbase_auth` 云函数；若是权限错误，检查第 2、3 步。
- 每次轮到你有 60 秒，超时 AI 托管；刷新页面或关掉再打开，会回到原来的房间。

## 当前版本

- 牌桌：每家这一轮出的牌摆在自己座位前，不出有气泡；炸弹、王炸、4A4 有特效；合成音效（可关）；记牌器显示其他三家还剩的牌。
- 手牌：一副牌排成一排，两副牌按点数竖排成列（掼蛋式）；点牌选择，按住滑过可以一次选一串。
- 手机：始终横屏，竖着拿时整个页面自动转成横版。
- 四个固定座位，0/2 与 1/3 两队；单机时你坐 0 号，其他席是基础 AI；联机时空位由 AI 补。
- 开局前选择一副牌（54 张，每队一人 14 张、一人 13 张）或两副牌（108 张，每席 27 张，默认），规则、AI 与结算相同，单局离线对战。
- 持红桃 3 者先出；两副牌依次比较红桃 3、黑桃 3、梅花 3、方块 3 的张数，完全相同时按种子决定。
- 支持选牌、合法出牌提示、压牌/不出、岔与勾、报片、名次与抓人结算。
- `?seed=414&decks=1` 可固定种子与牌数（`decks` 省略为两副牌）；相同种子和牌数可重放相同发牌与 AI 决策。
- AI 只接收自己的手牌及公开信息；其他玩家的手牌不会传给浏览器表现层。

## 微信小游戏

`minigame/` 是微信小游戏版本（Canvas 绘制，规则和 AI 与网页版共用）：可以单人和 AI 练习，也可以开房间邀请微信好友联机（微信云开发，空位 AI 补）。运行 `npm run build:minigame` 生成 `minigame/game.js` 和云函数 `minigame/cloudfunctions/room/index.js`，再用微信开发者工具导入 `minigame` 目录，详见 [minigame/README.md](minigame/README.md)。联机的服务端逻辑在 `server/`（纯 TypeScript，测试里用内存数据库跑）。

## 架构

```text
Browser UI (web/src)
        ↓ human actions / render-only view model
GameController + Basic AI (client/assets/scripts/{app,ai})
        ↓ applyAction
Pure TypeScript rules (client/assets/scripts/core)
```

浏览器 UI 不直接改手牌、回合或桌面状态。浏览器适配层只持有暂态选牌与动画状态；规则结果仍由同一个 reducer 产生。未来微信小游戏可替换最外层表现适配，不必重写玩法和 AI。

## 验证

```bash
npm run verify
npm run build:web
```

测试涵盖规则、AI、确定性回放、浏览器会话、小游戏和联机服务端（包括网页玩家的身份）。网页版没有账号或埋点；联机走微信云开发的 `room` 云函数。
