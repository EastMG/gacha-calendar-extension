# 二游日历 · 开发文档

> 面向开发与维护。用户向说明（功能、安装、数据来源）见 [README.md](README.md)。

## 构建

```bash
npm install            # 安装 gacha-calendar-core 与 esbuild
node make-icons.mjs    # 生成图标（仅首次或想改图标时；Node 内置 zlib 手写 PNG，字节可复现）
node build.mjs         # 产出 dist/
node build.mjs --zip   # 额外打出 release/*.zip（用于提交商店与 GitHub Release）
```

> 若 `npm install` 因环境限制跑不动（例如受限沙箱里 npm 无法 spawn 子进程），可退化为手工解包：
> `npm pack gacha-calendar-core @esbuild/win32-x64` 然后 `tar -xzf` 到 `node_modules/` 对应目录。
> `build.mjs` 会直接定位平台预编译二进制，不强依赖 npm 的 `.bin` 垫片。

### 为什么必须构建

MV3 **禁止远程代码**（不能从 CDN 取代码），所以 `gacha-calendar-core` 必须内联进扩展自己的 js。

`build.mjs` 用**一次** esbuild 构建产出四个入口 + **一份共享 core**（代码分割）：

```
dist/popup.js            旧 popup 入口        （几 KB）
dist/options.js          设置页入口
dist/panel.js            新面板入口（含 React，唯一的大块）
dist/refresh-worker.js   后台抓取入口
dist/chunk-<hash>.js     共享块：core 只在这里出现一次
dist/background.js       原样复制（SW），import ./refresh-worker.js 等
```

- 入口之间靠 `import "./chunk-<hash>.js"` 连接，**HTML 里只引入口**，不要写 chunk。
- chunk 名带内容哈希：内容一变名字就变，入口里的 import 由构建自动更新。
- 体积基准：四个入口各自内联 core 时 dist ≈ 2.1 MB；分割后 ≈ 780 KB（zip 约 240 KB）。
- `verify.mjs` 会检查：core 只内联一份（按 `function createEngine` 判断）、
  所有 JS 的相对 import 都真实存在、全部 JS 合计 < 1.2 MB。

### 升级抓取核心

```bash
# 1. 把 package.json 的 gacha-calendar-core 依赖改到目标版本并安装
# 2. 必须重新校验来源域名（core 扩表常带来新域名）
npm run verify:domains
# 3. 重建
node build.mjs --zip
```

> **当前内联的核心版本：`gacha-calendar-core@0.15.5`**（构建时会打印实际版本，设置页也能看到）。
> 注意：核心仓库的版本可能领先于 npm（未发布的修复拿不到），跟随 npm 上的最新版即可。

**这一步最容易出错**：`core` 一换来源，扩展就必须同步申请权限，否则那个来源在浏览器里
完全抓不到——不报错、不提示，只是那一行没数据，肉眼极难定位。真实发生过多次。

## 目录结构

```
manifest.json          MV3 清单（权限最小化：只申请 storage + 精确域名）
src/_locales/          i18n 消息（zh_CN / en）——**商店据此识别可用语言，不能删**
src/background.js      service worker：消息分发（proxyFetch / 测试通知 / 诊断）+ 角标 + 通知调度
src/transport.js       core 需要的 transport：直连 + 经 background 代发
src/storage.js         core 需要的 storage：chrome.storage.local 封装
src/view-helpers.js    展示层纯函数（倒计时/角色名精简/悬停文案/行渲染模型）
src/time-utils.js      时间解析唯一实现（面板/旧 popup/提醒/角标/ICS 共用）：优先 core `gacha`/`events` 主条目的 startTs/endTs（带 tz）；老缓存无数组时按 `[YYYY-]MM-DD` 文本 + 来源时区解析；`版本更新后 ~ 截止` 只取截止。回归：`node tools/test-time-utils.mjs`（已进 `npm test`）
src/entry-meta.js      来源显示名口径（与 core 的 getDefaultSourceName 逐支对齐）
src/ics.js             日历导出（RFC 5545 纯函数：转义 / 75-octet 折行 / UID / 生成）
（设置键）remindOffGames  「到期提醒（送达）」的逐条目**取消列表**（core 0.14.0 语义：默认全选，列表只装手动取消的；非数组 ⇒ 回落 []）。生效提醒 = 条目**展示中** ∧ 不在取消列表 ——「展示」是提醒的上位条件。设置页「条目」表的「提醒」列读写它
（设置键）refreshMode  "startup"（默认，浏览器启动后首次打开抓一轮）/ "interval"（按 refreshMinutes 间隔）
src/proxy.js           跨域代发白名单 + proxyFetch（SW 与后台抓取共用）
src/refresh-worker.js  后台抓取 worker（内联 core；只负责 runRefreshTick 的判定与抓取）
  · 调度只有一处：background 的 `gacha-tick` 闹钟（30 分钟）→ runRefreshTick → 角标 → 提醒；
    启动/安装/设置变更也走同一条 tickAndUpdate，panel/popup 不再自己判间隔（只兜底无缓存）。
  · refresh-worker 的边界：SW 会在空闲时被回收；抓取期间有网络活动不会被回收。
    万一被回收，core 在**最后一刻**才写 lastData/lastRefresh，下一轮闹钟会补抓，不会写半份数据。
  · refresh-worker 由 background.js `import`，所以它必须打成 **ESM**（bundleEsm），
    不能用页面那套 IIFE 打包（否则 SW 起不来、扩展加载失败）。
src/remind.js          到期提醒纯函数
dist/build-info.js     构建标记（每次 build 生成，设置页「关于」显示，用于确认加载的是不是最新构建）（照 DSH 移植：档位解析 / 折叠去重 / 通知文案 / 测试通知）
src/visibility.js      展示/隐藏判定与写回
src/popup.*            面板
src/options.*          设置页
src/popup-panel.html   新日程面板（实验）的 popup 宿主
src/panel.js           新日程面板的挂载与数据装配（React root / 刷新 / 时钟）
src/schedule/          新日程面板：一比一移植自 DSH 插件的组件与样式
  · 扩展侧新增：新面板底栏在「刷新」右侧加了「设置」（齿轮）按钮 → `chrome.runtime.openOptionsPage()`。
    DSH 面板嵌在应用里、设置由外壳打开，所以上游没有这个按钮；扩展里 popup 是独立窗口，
    没有它就只能"右键工具栏图标 → 扩展选项"。旧 popup 顶栏本来就有同款齿轮，两处图标已统一（16 viewBox / 1.5）。
  schedule-view.js      组件本体（原样移植，见「设计要点 5」）
  schedule.css          从插件提取的 sched/slot 样式 + DSH 主题变量兜底
src/verify-boot.js     启动自检（仅 `--verify` 构建时打进 background.js，正常构建不含）
build.mjs              构建（内联 core + 校验清单 + 打包 zip）
verify.mjs             静态校验
verify-live.mjs        端到端校验（真网络抓 67 款 + 渲染模型）
make-icons.mjs         生成图标
tools/check-domains.mjs    来源域名守卫（已并入 verify.mjs，每次提交自动跑）
tools/check-listing.mjs    商店文案与素材的硬性限制校验
tools/edge-publish.mjs     自动发布到 Edge 加载项商店（官方 Update API v1.1）
tools/verify-zip.mjs       release zip 自校验（自己解压 + 核 CRC32；也可当模块调用）
tools/verify-chromium.mjs  Chromium 运行时验证（需在普通桌面环境跑）
tools/i18n.mjs             i18n 消息解析（校验 __MSG_ 能否解析成真实文案）
tools/probe-i18n.mjs       真实浏览器验证 i18n 已解析
tools/make-store-assets.mjs 生成离线渲染夹具 + 商店素材
tools/icon-art.mjs         图标绘制与 PNG 编码（扩展图标与商店徽标共用同一份）
tools/serve-shot.mjs       临时静态服务（给夹具截图用；Playwright 禁 file://）
tools/test-domain-guard.mjs  域名守卫自测
tools/test-entry-meta.mjs    来源显示名口径自测
tools/test-options.mjs       设置页行为自测（DOM shim）
store/                     上架资料：逐字段文案、素材、上架与发版手册
docs/                      GitHub Pages 站点（隐私政策 + 落地页）
.githooks/pre-commit       提交守卫：BOM 检查 + build + verify + 商店文案校验
```

提交前先跑 `node verify.mjs && node verify-live.mjs`。仓库带了 `.githooks/pre-commit`
（BOM 检查 + 构建 + 静态校验 + 商店文案校验），启用方式：`git config core.hooksPath .githooks`；
单次跳过用 `DSH_SKIP_VERIFY=1 git commit ...`。

## 设计要点（改动前请先读）

### 0. i18n：`_locales` 既是给浏览器用的，也是给商店用的

`manifest.json` 的 `name` / `description` 是 `__MSG_extensionName__` / `__MSG_extensionDescription__`
占位符，靠 `src/_locales/<locale>/messages.json` 解析，并显式声明 `"default_locale": "zh_CN"`。

**为什么不能省**：除了浏览器要靠它解析扩展名，**Edge 商店也只把包里 `_locales` 声明的语言
列为可用的商店一览语言**。最早没有 `_locales`（硬编码中文）时，Partner Center 只认出
`English (United States)`，于是只能把中文塞进 en-US 那一行；补上 i18n 后才显示
**Chinese (China) + English** 两行语言。

改动注意：

- 新增语言 → 加 `src/_locales/<locale>/messages.json`，然后**重传包**；语言列表不能手工加
- `build.mjs` 会把 `src/_locales/**` 复制到 `dist/_locales/**`。漏了这步，扩展名会直接
  显示成字面量 `__MSG_extensionName__`（`verify.mjs` 与 `tools/check-listing.mjs` 都会拦）
- 验证真实浏览器里确实解析成功：`node tools/probe-i18n.mjs`

### 1. core 的 transport 契约（**最容易踩的坑**）

```js
transport = {
  // 直连：CORS 放行的源 → 返回 WHATWG Response（core 自己看 ok/status/text()/json()）
  fetchRaw(url, opts),
  // 代发：没有 ACAO 的源 → 返回**目标站原始 body 字符串**（不是 { status, body } 对象！）
  fetchViaProxy(url, { referer, headers, body })
}
```

`fetchViaProxy` 返回错形状**不会报契约错误**，只会让每一款游戏都静默变成"抓取异常"，非常难定位。

### 2. 为什么必须经 background 代发

约**六成**的来源站在响应里**没有** `access-control-allow-origin`（如 Bwiki / canmoe / fz.wiki /
万美 / 蔚蓝国服 / Nexon / GameKee / 赛马娘 / FGO / p5x / 少前2 / 1999 / 崩坏3 等），
浏览器在页面上下文里会直接拦掉这类跨域请求；而 service worker 凭 `host_permissions`
可以真正跨域，并能自行设置 `Referer` / `Origin`。

> 具体比例随 core 换来源而变，**不要照抄数字**。复测方法：对每个主来源域名发一次请求，
> 看响应有没有 `access-control-allow-origin`。当前清单以 `npm run verify:domains` 的输出为准。

### 3. 安全红线与来源域名守卫

- `src/proxy.js` 的 `ALLOW_HOSTS` **必须保留**（background SW 与 refresh-worker 共用）：没有它就是"任意内网地址请求器"（SSRF）
- 消息来源做校验（只接受本扩展自己的页面），否则任何网页都能驱使扩展发请求
- `manifest.host_permissions` 不申请 `<all_urls>`：既是商店审核要求，也让权限提示可接受

**来源域名守卫**（`tools/check-domains.mjs`，已并入 `verify.mjs`，每次提交都会跑）：
它把 core 实际抓取的每个域名，与 `manifest.host_permissions` 和 `background` 白名单逐一对齐，
并反向报告"已申请但 core 当前不再使用"的域名，便于精简权限面。

```bash
npm run verify:domains     # 只看域名覆盖
npm run test:domains       # 测守卫自身：该失败时失败、该通过时通过
```

> ⚠️ **动态域名**：有的来源地址是**接口响应里给的**，静态文本里扫不到 ——
> 例：GameKee 的 `content_cdn` 指向 `//api-cdn.gamekee.com/…`（2026-10-21 用户实测
> `host-not-allowed:api-cdn.gamekee.com`）。这类域名只能按**域**授权：
> manifest 写 `https://*.gamekee.com/*` + 裸域，`ALLOW_HOSTS` 写父域 `gamekee.com`
> （`hostAllowed` 用 `endsWith("." + allow)` 匹配）。检查器已支持通配条目
> （`manifestCovers`），并有用例 5 守着这条路径。

> ⚠️ **需要伪造 Referer 的来源**：Chrome 的 `fetch()` 会丢弃禁止头 `Referer`，
> 后台代发也设不上。GameKee 的 CDN（`api-cdn.gamekee.com`）却只认
> `Referer: https://www.gamekee.com/`（实测：无 Referer / 扩展自身 Referer / 带路径 Referer 全 567，
> 恰好纯 origin → 200）。做法：`src/dnr.json` 用 `declarativeNetRequest` 的
> `modifyHeaders` 在请求发出前注入 Referer，manifest 声明
> `declarativeNetRequestWithHostAccess` + `declarative_net_request.rule_resources`。
>
> ⚠️ **build.mjs 写 manifest 是字段白名单**：新增顶层字段（如 `declarative_net_request`）
> 必须同步加进 `mf = {...}`，否则会被**静默丢弃** —— 症状是"规则文件在产物里、但规则集没加载"。
> verify.mjs 已加产物级校验守着这条。

> 图标域名（仅用于 `<img>`）与抓取域名分开统计：前者只要在 `host_permissions` 里，
> 不需要进代发白名单。**这张清单必须从 core 动态推导，不要写死**——core 换图标源会让
> 写死的名单过期，进而让校验器对不存在的问题报错（已踩过一次）。

### 4. 请求头：**脚本能设什么、不能设什么**（2026-11-29 实测，别再猜）

用「本地回显服务器 + 真扩展 SW」实测（只走 127.0.0.1，不碰来源站），得到三条硬事实：

| 头 | 扩展 SW 的 `fetch` 实际发出 | 脚本能否控制 |
|---|---|---|
| `Origin` | **`chrome-extension://<扩展 id>`**（每次都带） | ❌ 设了被丢弃 |
| `Referer` | **null**（`headers.Referer` 与 `referrer:` 选项都无效） | ❌ 只有 `dnr.json` 的 modifyHeaders 能注入 |
| `User-Agent` | 浏览器真实 UA | ❌ 设了被丢弃 |

推论：
- `src/proxy.js` 里**不要**再写 `Origin`/`Referer`/`User-Agent` —— 写了也是空操作，只会误导后来人。
  GameKee CDN 的 Referer 靠 `dnr.json` 那条规则，这才是唯一生效路径。
- core 给闪耀暖暖（`nikki4`）要求的 `noOrigin`（"别发 Origin"）在扩展里**天然满足吗？不满足**：
  浏览器总会带 `chrome-extension://` 这个 Origin。**但实测真机 nikki4 正常返回数据** ——
  说明它拒绝的不是任意 Origin，而是**来源站自己的 origin**（`https://nikki4.papegames.cn`）。
  所以浏览器版不需要为它加 DNR 删 Origin 的规则；只有用伪造 `Origin: 目标站自身` 的脚本才会 403。

### 4b. 离线夹具（`tools/make-store-assets.mjs`）的保真边界

夹具用 **Node** 跑 core 拿真实缓存，再灌进 chrome.* 桩渲染截图。Node 没有浏览器的头过滤，
也不能伪装 TLS 指纹，所以：

- **完全不带 Referer/Origin ⇒ 只有 6/61 有数据**（这些站的 WAF 挡 Node 客户端）；
- 所以夹具必须补 `Referer`/`Origin` 才能拿到可用数据 —— 这是**近似**，不是复现；
- 但**必须尊重 core 的 `noOrigin`**：`nikki4` 的 `/api/` 只要带 `Origin` 就 403。
  2026-11-29 之前夹具写死 `Origin: target.origin`，导致截图里稳定出现
  「卡池失败：闪耀暖暖」—— 那是个**只在夹具里存在**的假失败，真机里 nikki4 一直有数据。

**真机基线**（无任何伪造头，跑 `dist/` 一轮；0.15.0 时点实测）：61 款里 **43 款至少一侧有数据**；
其余 18 款中 9 款是"来源未配置"的出厂隐藏项（`gbf`/`tof`/`hl`/`crashfever`/`kancolle`/
`pengpeng`/`browndust2`/`reso`/`ddlezj`），剩下几款属当期未公布。判断"某个源坏了"时，
**先跑真机基线，别用 Node 夹具的结论**。

### 5. 新日程面板：从 DSH 插件一比一移植（实验特性）

新日程面板**不是重写**，而是把插件的组件与样式**原样搬过来**，只在边界上做适配。

| 部分 | 来源 | 处理 |
|---|---|---|
| 组件本体 | 插件 `src/client/80-components.js` 第 66-98 行（GameIcon）、第 192-1082 行（日程常量 / 纯函数 / 近期卡片 SlotCard / ScheduleView） | 原样移出到 `src/schedule/schedule-view.js`。该文件是 JSX 的**转译产物**（直接调 `react/jsx-runtime`），因此保留其原始代码，不改写渲染逻辑 |
| 样式 | 插件 `src/client/70-styles.js` 的 `STYLE` | 按选择器提取 sched / slot / marq / inner 相关规则到 `src/schedule/schedule.css`，**规则本身零改动** |
| 主题变量 | 插件依赖 DSH 宿主的 `--dsw-alias-*` | 扩展里没有宿主，故按 DSH 主题包的**真实取值**补齐兜底（浅色为默认，深色走 `prefers-color-scheme`） |
| 依赖 | `react`、`react/jsx-runtime` 由宿主注入 | 改为 npm 依赖，构建时以**生产版**内联（见下） |
| 其它纯函数 | `60-helpers.js` / `15-env.js` / `25-parser-shared.js` | `normalizeFail`/`cleanRoleNames`/`parseDisplayRange`/`sideFailText`/`buildRowTitle` 从 `view-helpers.js` 引入（同一份实现）；时区换算（`sourceOffsetMinutes`/`sourceWallParts`）与窗口格式化（`fmtWindow` 等）随组件一并补齐 |
| 数据装配 | 插件 `CalendarPanel` 的 `visible → games` 合并 | 在 `src/panel.js` 里按同样的字段拼装（banner / event / roles / datesRaw / hover / 失败状态），并补 `tz` 与主题色 |

**宿主形态（两种，共用同一份 panel.js）**：

| 页面 | 尺寸 | 用途 |
|---|---|---|
| `popup-panel.html` | 520 × 600（popup 硬上限 800×600） | **工具栏弹窗（唯一宿主）**：高度固定 ⇒ `.gacha-cal-sched-body` 内部滚动、底栏常驻 |

> ⚠️ 早期还有个 `panel.html`（520 × 不定高的独立页面），是面板还不能进 popup 时的宿主。
> v0.2.13 起改成 popup 后它就没有任何入口了（`onClicked` 也永远不会触发），v0.2.23 已删除。

`panel.js` 通过 `body.popup-host` 判断宿主；「近期」默认最多显示 **2 条**（`nearLimit: 2`，
展开后仍可看全部、其余靠 4s 轮换）—— 实测 popup 首屏可见「概览 + 近期 2 条 + 2 个完整游戏行 + 底栏」。

近期卡片（`SlotCard`）的版式改成**卡片整体左右分栏**：左边是那张大的（进度环 + 图标 +
游戏名/剩余天数/标题/档期，内部布局不变），右边是「接下来三条」列表（原来是整行排在下方）。
高度 401 → 267px，中间用竖分隔线。

> ⚠️ 记录一次改错：v0.2.14 先把它理解成"大卡内部改左右"（图标左、文字右），方向错了；
> v0.2.15 纠正为"卡片分栏"。两者 CSS 都只动 `.gacha-cal-sched-slot` / `.gacha-cal-slot-more` 的外层排布。

> ⚠️ 第二条教训（尺寸必须由**盒子**决定）：`.gacha-cal-slot-ring` 是 `position:relative` 的
> 132×132 盒，图标 `.gacha-cal-slot-ic` 用 `inset:0` 相对**盒子**居中。只缩盒内 `svg`
> （132→112）而盒子不变 ⇒ 圆环中心 56、图标中心 66，错开 10px = 看起来"大图标歪了"。
> 正解：改盒子的 `width/height`（96×96）、`svg{width:100%;height:100%}`、图标固定 60×60。
> 实测三者中心偏差为 0。
开启开关时 `background.js` 只切换 `chrome.action` 的 popup，不再打开标签页；关闭时恢复原 popup。

> ⚠️ **要改新面板，请先改上游插件再重新移植**，不要在 `schedule-view.js` 里直接改，
> 否则两边实现会漂移（该文件顶部有同样的提示）。

> 📌 React 必须按生产版打包：`build.mjs` 里传了 `--define:process.env.NODE_ENV="production"`。
> 漏了它，esbuild 会保留开发版分支，`panel.js` 会从 ~700KB 涨到 ~1.5MB 并带调试告警。

#### 扩展侧改版（不属于上游）

在移植版基础上，本扩展对面板做了两处**有意偏离上游**的版式改动，均以组件可选 prop 实现
（不传时行为与上游一致）：

| prop | 取值 | 作用 |
|---|---|---|
| `topMode` | `"recent"` / `"slot"` | 顶部区域**同一个位置**二选一：近期列表 / 近期卡片。两个 DOM 都挂载，用 CSS `display:none` 隐藏未选中的那个 |
| `stacked` | `true` | 游戏表改为**每款游戏两行**（第一行卡池、第二行活动），左侧游戏名跨两行 —— 目的是节省宽度 |

配套内容：

- 开关来自设置页「实验特性」：`newPanel`（总开关）与 `panelTop`（顶部区域二选一）
- 版式 CSS 追加在 `schedule.css` **末尾**的「扩展侧改版」区块，全部挂在修饰类上
  （`--stacked` / `--recent` / `--slot` / `.gacha-cal-sched-lines` / `.gacha-cal-sched-linecap`），
  不改动任何一条移植来的规则
- 面板宽度从上游的 690px 收窄到 **520px**（`popup-panel.html` 的 `#root` 宽度），游戏名列 152px
- **每行不显示「卡池 / 活动」指示**（2026-10-21 定稿）：实测去掉后内容本身已足够区分，
  行高由 93px 降到 75px、整表 4777 → 3977px。曾试过「指示与标题同行」的备选方案，
  省同样高度但观感更挤，未采用

> 组件文件顶部与改动点都标了「扩展侧改版」注释，便于日后与上游比对。


## 测试

```bash
npm test                   # 跑下面三个自测
npm run test:domains       # 域名守卫的通过与拒绝路径（在沙箱副本里用"冒牌 core"）
npm run test:meta          # 来源显示名口径（标签 / 域名兜底 / 未配置 / 容错）
npm run test:options       # 设置页行为（用极简 DOM shim 在 Node 里跑真实 src/options.js）
```

`test:meta` 锁住 `defaultSourceName` 与 core 的 `getDefaultSourceName` **逐支同口径**：
有标签用标签 → 无标签有地址退到域名（去 `www.`）→ 都没有则显示**裸「未配置」**。

`test:options` 覆盖条目渲染、来源下拉文案、内联自定义地址、删除与恢复、出厂默认隐藏三态。
用 DOM shim 而非浏览器：本机的浏览器自动化取证一直不稳定（CDP 求值不通、扩展页 dump 受限），
而设置页逻辑用假 DOM 驱动更确定，也能直接断言"点了删除之后 storage 里究竟写了什么"。

## 验证状态（诚实说明）

| 验证 | 结果 |
|---|---|
| 静态校验（manifest 合法性、零远程代码、权限最小化、来源域名覆盖、图标、版本一致） | **通过** |
| 设置页行为自测（渲染 / 内联自定义地址 / 删除 / 恢复 / defaultHidden 三态） | **通过** |
| 域名守卫自测（该失败时失败、该通过时通过） | **通过** |
| 端到端：真网络抓 **67 款**（与扩展同一份 transport 契约、同一份 core） | **通过（卡池 22/28、活动 22/28）** |
| 端到端：渲染模型（与 popup 同一份纯函数）逐项断言 | **通过** |
| 真实 Chromium：渲染构建产物（面板） | **已取证**（见 `assets/popup.png`） |
| 真实 Chromium：加载扩展本体并实抓落库 | ⚠️ 未在本机取证，请在普通桌面环境跑 `node tools/verify-chromium.mjs` |

### 已取证的部分：面板渲染

`assets/popup.png` 是用**真实浏览器**渲染 `dist/` 的构建产物（`dist/popup.js` + `dist/popup.css`）得到的，
数据是**真网络抓的一轮结果**。复现方式：`node tools/make-store-assets.mjs` 生成离线夹具
（Node 真抓一轮拿缓存 → 灌进 chrome 桩），再用 `node tools/serve-shot.mjs` 起临时静态服务、
浏览器打开 `_lab/popup.html` 截图。之所以这么绕：真实扩展里截图要靠 CDP，而 CDP 在本机不通，
且 Playwright 禁止 `file://`。夹具渲染的是**同一份构建产物**，只是数据来自离线种子。

### 尚未取证的部分及原因

**"实抓结果写进浏览器 storage"这一步未能在本机截到**，两个具体原因：

1. `--virtual-time-budget` 会**快进虚拟时间**，而 headless 截图在 load 事件即触发，
   **不等真实网络** → 截图里数据列仍是占位符 `—`
2. service worker 写 `chrome.storage` 后，Edge 的 LevelDB 在进程退出前未把内容刷到可读的
   `.log/.ldb` 里，所以从 profile 里读不到报告

**这两条是实现细节，不代表功能有问题**：数据侧的正确性已由 `verify-live.mjs` 覆盖。

### 环境侧的一个真实约束（记录以免重复踩）

在有**文件沙箱**的环境里，Chromium 系浏览器**根本无法执行扩展代码**：浏览器日志持续报
`Failed to grant sandbox access to ... 拒绝访问 (0x5)`；用三个文件的最小扩展做对照，
service worker 连一行 `console.log` 都没有；headless 模式直接崩溃；Node 内置 WebSocket 与
DevTools 协议层不通（能握手、命令零响应）。

**解除文件沙箱限制后立刻恢复**：同一套脚本下，Edge 成功加载扩展、popup 页面正常打开、
service worker 正常执行并创建存储目录。所以在受限环境里跑验证脚本前，先确认浏览器能正常启动。

## 人工确认清单（30 秒）

在 `edge://extensions` 加载 `dist/` 后：

- [ ] 工具栏出现「二游日历」图标，点击能弹出面板
- [ ] 面板显示条目行（默认 **58 行**：67 款减去 9 款出厂默认隐藏）
- [ ] 顶部显示「数据：联网数据 · 成功 N/28」（首次打开会自动抓一轮，约 5～15 秒）
- [ ] 卡池列显示角色名，**悬停**能看到池名与时间
- [ ] 起止列显示「还剩 X 天 X 小时 X 分钟」倒计时
- [ ] 点右上角齿轮能打开设置页；设置页「开始自检」能跑出报告
- [ ] 切换某项的「展示」后，回到面板该行消失

## 上架与发版

**已上架**：[Edge 加载项商店页](https://microsoftedge.microsoft.com/addons/detail/mkfokebcmknjnbjceabimdchdfhbdhhc)
（Store ID `0RDCKFJTD9J2`）。

上架流程、平台限制、表单避坑与发版命令全部整理在 **[store/PUBLISHING.md](store/PUBLISHING.md)**。
要点摘录：

- 首次提交只能人工（官方 Update API 不提供"创建产品 / 修改商店元数据"的端点）；
  之后每次发版可用 `node tools/edge-publish.mjs` 一条命令完成
- 凭据走环境变量 `EDGE_CLIENT_ID` / `EDGE_API_KEY` / `EDGE_PRODUCT_ID`，**不进入仓库**
- **版本号必须递增**：`manifest.json` 与 `package.json` 必须一致（`build.mjs` 强制校验），
  且上传版本必须大于商店现有版本，否则 API 返回 400
- **审核期间无法发布新版本**：同一扩展只能有一个在审提交，需等前一版出结果

---

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
