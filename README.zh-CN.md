# dsh-edge-glow

[English](README.md) | **简体中文**

围着**整个原生 DSH 窗口**跑的一圈「Apple Intelligence 式活光」：它沿操作系统的窗口边框走 ——
标题栏那条边、左、右、底边以及四个圆角 —— 而不是画在网页内部。空闲时完全干净；智能体开始干活
时渐入，在思考 / 流式输出 / 工具调用期间持续流动，一轮结束时渐出（崩溃、手动停止、取消都算）。

![dsh-edge-glow —— 左边空闲，右边运行中](preview.png)

<sub>左：空闲，边框干净。右：`agent/status = running`，光绕着整圈窗口跑。两张都是同一个 2560×1440
窗口，缩到 1470×1000；预览里窗口内容做了像素化处理。</sub>

```
┌──────────── DSH Host process (node) ─────────────┐        ┌──── helper process ────┐
│ index.js  agent/status · api-session/status · err│  IPC   │ helper/main.js (Electron)│
│   → layer.js  busy aggregation, debounce, poll   │◀──────▶│   tracks the frame hwnd  │
│      native.js koffi → user32 / dwmapi           │ named  │   positions a click-     │
│        (window rect, DWM frame, radius, raise)   │ pipe   │   through, layered child │
│      helper-process.js spawns / reaps the helper │        │   window               │
└──────────────────────────────────────────────────┘        │   glow.html + glow.js    │
                                                             │   WebGL2 shader: living  │
                                                             │   rim + bloom + haze     │
                                                             └──────────────────────────┘
```

宿主半边是 DSH 插件生态里一个普通的 cordis 插件；worker 半边是插件自己拉起并持有的 Electron 进程。
不 patch 任何 DSH 文件，也不启动第二个 DSH（helper 以 `ELECTRON_RUN_AS_NODE` *unset* 的方式跑，app
路径就是插件目录）。

着色器是按有符号距离做的「边」：`sd` 是到窗口矩形的距离，外侧为负、内侧为正。一条芯带
（`exp(-|sd|/σ)`）、一圈宽泛的外发光、一层很暗的氛围光、再加一点向内的微光，各自用
`smoothstep(0, 3σ, ±sd)` 门控，只在边线的自己那一侧存在；颜色按周长坐标取调色板色相，靠一段很慢的
时间流动加两层噪声推动，再加一个弧长位置，让调色板带比周长短（不会出现接缝）。抖动、肩部色调曲线和
画布边缘渐隐一起保证没有色带、没有硬边。

亮芯**严格在边框线外侧**。贴着窗口自己那一侧的细线看起来就是压在 UI 上的一条色带，所以普通窗口上光
到轮廓线为止，应用自己的像素一点不动。

只有**占满显示器**的窗口才会在内侧有光（`innerBand: auto`，默认值）。那种窗口的边就落在显示器边缘，
外侧有一半在屏幕外，窗口里要是没有东西，这条边看上去就是死的。所以在那里画的是同一条调色板上的
*细*光带，位置在边框线往里 `innerInset` px，避免和外侧那圈并成一条双倍宽的带；再加两段短衰减
（约 12 px 和约 5.5 px）把颜色带进窗口里 —— 读起来是「光从边框里透出来」，不是「给窗口描了个亮框」。
这条光带保持满饱和，越往窗口里越深，所以永远不会显得灰白。`innerWidth`（0.6）缩它的芯宽，
`innerGain` 管亮度。`innerBand: true` 强制到处都画，`innerBand: false` 一次都不画。

## 安装

要求 **DSH Desktop 0.3.0-rc.4 或更新版本**，Windows 10/11。覆盖层用的是 DSH 本来就带的 Electron
二进制和 DSH 本来就加载的 `koffi` 绑定，所以不需要编译，也没有 `npm install` 这一步。

这个仓库只有源码 —— 没有发布到 npm。把 checkout 挂进 DSH 的 profile：

```powershell
git clone https://github.com/anonRTtty/dsh-edge-glow.git D:\dsh-edge-glow
```

然后编辑 `$DSH_HOME\profiles\<profile>\package.json`，让 profile 依赖这份 checkout 并把它列进 bundle：

```json
{
  "dependencies": { "dsh-edge-glow": "link:D:/dsh-edge-glow" },
  "dsh": { "profile": { "bundles": ["dsh-edge-glow"] } }
}
```

跑一次该 profile 的 install，让 `node_modules/dsh-edge-glow` 变成指向 checkout 的 junction
（`link:` 依赖会这么做，或者你自己建这个 junction），然后**重启 DSH 一次**，bundle 列表才会被重新读取。

| 东西 | 位置 |
|---|---|
| 源码 | 你 clone 下来的那份 checkout |
| profile 依赖 | `$DSH_HOME/profiles/<profile>/package.json` → `"dsh-edge-glow": "link:<checkout>"` |
| profile bundle | 同一个文件 → `dsh.profile.bundles` 里要有 `"dsh-edge-glow"` |
| link junction | `$DSH_HOME/profiles/<profile>/node_modules/dsh-edge-glow` → checkout |
| 设置文件 | `$DSH_HOME/dsh-edge-glow/settings.json` |

确认它被认到了：`plugin_manager list_bundles` 会报
`{"name":"dsh-edge-glow","enabled":true,"installed":true,"source":"link:<checkout>"}`。

插件行会在第一次加载时落到插件管理器里，默认是关闭的，必须启用才生效。启停不用改文件：插件管理器里
那一行，或者 profile 的 `cordis.patch.yml`。切这一行会在**运行中的** Host 里重新 apply 插件
（`plugin_manager set_plugin target="include:dsh-edge-glow"`），所以改代码、改配置都不用重启 DSH；
只有 bundle **列表**变了才需要重启。

由于覆盖层是宿主拉起的，插件一被禁用就什么进程都不起。

## 边缘光的行为

* **跟着窗口走**：亮着时每 `busyPollMs`（56 ms）、熄灭时每 `idlePollMs`（260 ms）重读一遍 DWM 边框
  矩形、圆角半径和缩放（`dwmapi`/`user32`），所以移动、缩放、最大化、还原、改 DPI 永远同步；画布按
  DIP × 缩放算，混合 DPI 的多屏也不会错位。鼠标拖窗口时节奏提到约 9 ms，并且 `SetWindowPos` 带
  `SWP_ASYNCWINDOWPOS`（覆盖层进程从不阻塞 DSH 线程），所以光带是贴住边框的，不会落后约 100 ms。
* **遵守 DSH 的 z-order**（见下一节英文说明）：覆盖层是 DSH 边框 hwnd 的 *owned* 窗口
  （`GWLP_HWNDPARENT`），在桌面的层叠顺序里**紧贴自己的 owner 上方**、**永不 topmost**，所以任何盖住
  DSH 的窗口也会一起盖住这圈光。
* **只在窗口自己的轮廓上**（`clipToScreen`）：*占满显示器*的窗口（最大化，或吸附到整个工作区）每边
  比屏幕大 8 DIP，底部 8 DIP 压在任务栏后面，所以那里的轮廓取「边框 ∩ 显示器工作区」，亮芯落在你真能
  看见的那条边上。其它窗口永远不被裁剪：把窗口拖出屏幕一半，光带跟着它自己的边走出桌面，而不是跳到
  显示器边缘 —— 画布就是探出屏幕，屏外的部分不画。
* **只在该有内光的地方有内光**（`innerBand: auto`）：普通窗口只有外侧发光，里面什么都没有；占满显示器
  的窗口在边框内侧多一条薄的饱和光带加它的溢出。它和外侧用同一个调色板、同一道行波 —— 不是调暗的
  副本，也不是另起一层在轮次开始时鼓一下的光 —— 所以看起来是同一个光源。
* **两套尺度，一道光**（`fullWidth`/`fullGain` 对 `winWidth`/`winGain`）：占满显示器的窗口从里面看
  这条边，普通窗口从外面看，这两种情况确实需要不同的宽度和亮度。每种模式保持自己的尺度；颜色和速度
  共用，所以在两者之间切换改变的是光*怎么坐*，不是它是什么颜色。四个键都是 1/1 时就是调好的样子。
* **轮次开始时光绕着边框画一圈**（`wakeSweep`，500 ms）：不是整圈一起渐入，而是一道前沿沿轮廓跑一圈、
  身后留着亮带；多出来的光随后退掉，静止时还是 `comet`/`tail` 说的那样。它是跑马灯之上的一次性瞬态，
  不是第二道门：把 `wakeSweep` 设成 `0` 就回到整圈渐入。
* **线两侧共用一个弧长坐标**：决定调色板颜色的周长参数，以前是拿「矩形缩小一个圆角半径」去分类的，
  落在框线*内侧*几 px 的点会被分进圆角分支，而圆角分支的角度在一个象限里是常数，于是内侧每个象限
  一片平色、每条边中点处跳约 120° —— 就是「一圈没有渐变的亮框」。现在改按最近的边分类，色相在线两侧
  都连续（实测：上边每 60 px 最大跳 8.4°，原来是 119.8°）。
* **没有矩形的雾**：矩形的距离场等值线本身就是矩形，所以任何平滑均匀的衰减 —— 不管多淡 —— 都会描出
  一个窗口形的框，眼睛一下就能找到。现在发光的*触及距离*沿周长起伏、缓慢漂移
  （`exp(-dOut / bloomW)`，`bloomW = 6.6…11.4 px`，由一层粗噪声驱动），原来那片宽氛围光换成了一圈
  约 20 px 就消失的紧凑光晕，远处还带一点颗粒（8 px 一格，过 5 px 开始显现），让拖尾读起来是散开的光
  而不是一层半透明膜。光带本身仍然干净均匀。
* **亮度对几何不敏感**：行进的亮度波以前是按「周长的噪声采样」定相位的，于是每次改尺寸 —— 最大化、
  还原，或拖一个全屏窗口（会把窗口还原）—— 相位最多偏 2.4 rad，光带会先闪亮约 1.9 倍再飘回来。现在
  波只依赖周长坐标和时间（`0.94 + 0.06 * sin(...)`），噪声只驱动色相，而色相变化读起来是变色，不是
  闪一下。
* **从不抢输入**：`transparent + frame:false + focusable:false + skipTaskbar`，并强制
  `WS_EX_NOACTIVATE | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_LAYERED |
  WS_EX_NOREDIRECTIONBITMAP` —— 不在任务栏、不在 Alt-Tab 里，点击直接穿透到 DSH。

## 设置页（设置 → 跑马灯）

插件带一个 Client 半边（`client.js`，`dsh.client.platform: 'web'`），在应用设置侧栏里注册一个页面：
id `edge-glow`，顺序 `31` —— 紧跟在 窗口尺寸 / 用量（30）后面、浏览器那一行前面。

它把 28 个控件分 8 组摊开 —— 外观（intensity、energy、saturation）、流动（flowSpeed、cycles、comet、
tail）、内圈（innerBand、innerWidth、innerInset、innerGain）、全屏/窗口两套（fullWidth、fullGain、
winWidth、winGain）、渐入渐出（fadeInMs、fadeOutMs、wakeSweep）、贴合（margin、radius、clipToScreen）、
性能（idlePollMs、busyPollMs、helperLazy、keepAliveMs）和 诊断（log、verbose、enabled）。每个控件都带
一行说明，讲它管什么、调过头是什么样，用的是应用自己的语言。屏上的值*就是*正在跑的值，所以字段的初始
默认值就是 `config.js` 里那些。

改一个控件会把值 POST 到 `/api/edge-glow/settings`，宿主在同一个 tick 里应用给活着的 helper：
`layer.setTuning()` 重写共享的 config 对象、给渲染进程发 `{ cmd: 'config' }`、再强制重发一次几何，
所以不用重载插件、也不用重启 helper。有一个「恢复默认值」按钮（4 秒内点两下），会删掉覆盖值、重新
加载 patch 行里的默认值。

为什么用 HTTP 而不是 IPC：Host 侧插件拥有一个 `webServer` 路由，但跟桌面窗口之间没有通道，而 Client
半边可以在应用内同源 `fetch()` 那个路由。不引入额外依赖，也没有构建步骤：

| 路由 | 鉴权 | 作用 |
|---|---|---|
| `GET /api/edge-glow/settings` | `anonymous` | 当前值 + 整张字段表（标签、提示、范围、控件类型） |
| `POST /api/edge-glow/settings` | 应用对端（`required`） | `{ patch }` 夹取后持久化并实时生效 |
| `POST /api/edge-glow/settings/reset` | 应用对端（`required`） | 删掉覆盖值，回到 patch 行 |

读是开放的，方便从 shell 或本地标签页看当前值；写需要桌面应用自己的凭证，因为它会真的改变这圈光的
样子。两个方向都仍然过 handler 的「回环主机 + 同源」检查。

持久化：`$DSH_HOME/dsh-edge-glow/settings.json`，原子写入（临时文件 + rename），半截文件不会悄悄退回
默认值。未知键和坏 JSON 直接丢掉。`cordis.patch.yml` 仍然是*默认值*的、可纳入版本管理、可审查的地方；
设置页永远不改它。

## 疑难排查

* **什么都没发生**：看 `$DSH_HOME/dsh-edge-glow/glow.log`。它会先来一行 `diag plugin apply …`，然后是
  `edge-glow: layer armed`。如果看到 `warn … Win32 layer unavailable (… koffi unavailable …)`，说明
  koffi 绑定没找到 —— DSH Host 进程启动时**完全没有 `DSH_*` 环境变量**，所以 `native.js` 是靠
  `process.execPath`（DSH 二进制）和 `process.argv` 找安装根目录，再往下找 `node_modules/koffi`
  （直接的，或者在 `app.asar` 里）。还不行就用 `ELECTRON_RUN_AS_NODE=1` 跑
  `"<DSH exe>" script.mjs` 复现同一个文件。
* **没有光也没有进程**：helper 运行时没找到。设 `electronPath`（任何 Electron ≥ 30 都行），或者装一个
  自带运行时的插件；报错里会列出它试过的路径。
* **helper 起来又死、一直循环**：`glow.log` 里是 `helper failed N×; retrying in Ns`。间隔翻倍到 12 s
  封顶，坏掉的运行时不会每秒拉一个 Electron；把上面两条的原因修掉，下一轮就会清掉退避。helper 3 秒内
  没报出覆盖层会被杀掉并记一次失败，而不是永远卡在「starting」。
* **一轮结束光了还亮着**：以前丢一个 `turn/end`、智能体崩了或用了奇怪的 session id，就会让光一直亮。
  现在每个「忙」源都带时间戳：没有任何其它来源认领的轮次在静默 45 分钟后过期，
  `agent/status`/`api-session/status` 条目 30 分钟过期，连续亮 3 小时直接清掉。三种情况都走正常的渐出。
* **有光但不动 / 位置不对**：查 `glow.log` 里的 `attached to frame`、`overlay ready hwnd=… dpr=…` 和
  `fps=/alpha=` 指标；`probe[...]` 会给出沿边的 alpha 剖面（负偏移是窗口*外侧*）。
* **拖快了光带落后**：窗口跟踪是轮询，不是回调 —— Host 是个普通 Node 子进程，没有 Win32 消息泵，
  `SetWinEventHook` 的回调永远不到（在装了 hook 的情况下挪窗口的探针收到零次回调；代码留着这个绑定
  但不安装）。替代办法是窗口*移动*之后 640 ms 内把轮询提快 6 倍，能压在 16 ms 一个拖步以内。真落后了
  可调的是 `busyPollMs`（56）和 `flowSpeed` —— 不是 hook。
* **光浮在别的应用上面**：那是老的 `HWND_TOPMOST` 版本。重载插件（关一次再开）或重启 DSH；当前版本会
  打印 `info edge-glow: attached to frame hwnd=… (owned, not topmost)`，`native.js` 里也不再拿
  `HWND_TOPMOST` 当插入点。用任意窗口检查器验这个不变量：覆盖层的扩展样式（`ex=0x…`）不能有 `0x8`，
  覆盖层的层叠名次必须正好是边框名次 − 1。
* **窗口里面没有光**：普通（非最大化）窗口的默认就是这样 —— 光故意停在轮廓上。最大化的窗口会有向内的
  一层光；对着 DSH 亮面板觉得太淡，就把 `innerGain` 调到 1.3–1.8，或把 `innerWidth` 调到 1.3。只有
  占满显示器的窗口才有它：看日志那行是不是以 `inward glow on` 结尾。`innerBand: true` 会强制给普通
  窗口也打开，`false` 到处都关掉。
* **最小化之后光要好几秒才回来**：三处都得改 —— `hideOverlay` 以前留着 `active`，于是还原时的
  `showOverlay` + `setActive(true)` 给渲染进程什么也没发，它就一直是暂停的，直到 4 秒的存活探测再踢
  一脚；渲染进程又在 `document.visibilityState === 'hidden'` 上锁死，而 Chromium 在
  `ShowWindow(SW_HIDE)` 之后可能一直保持这个状态；外加隐藏态轮询是 260 ms。现在还原路径立即发
  `state active`，循环只由 pause/pause-clear 协议驱动，隐藏的边框每 60 ms 轮询一次。实测回来的时间：
  约 0.5 s。
* **最大化时光好像消失了**：查 `clipToScreen` 和日志 `rim clipped to the visible outline (l,t,r,b = …)`。
  最大化的边框每边比屏幕大 8 DIP，所以加裁剪之前亮芯落在屏外，只有淡淡向内拖尾勉强够到界面。开了
  `clipToScreen: true` 之后着色器把整条光带滑到可见轮廓上，亮芯就落在屏幕边缘了。
* **切换模式后光带会亮闪一下**（最大化、还原，或拖动一个最大化的窗口）：比当前版本旧的构建用「周长
  坐标采样的噪声场」给定相位，改尺寸就把波形相位挪了，然后慢慢飘回来。现在波只依赖周长和时间；如果
  还看到跳，确认 helper 重启过（切一下插件），并且 `glow.js` 里有 `float wave = 0.94 + 0.06 * sin(`。
* **光带外面有一圈淡淡的长方框**：矩形的距离场等值线是矩形，所以平滑均匀的衰减总会描出一个框。着色器
  里有三个旋钮管远场：`bloomW`（基数 6.6 px，起伏 4.8）定发光能够多远；`reach`（基数 13 px）定那圈
  紧凑光晕；`grain` 段（8 px 一格，±22 %）定拖尾有多斑驳。把 bloom 或 reach 的基数调大，光晕变宽、
  框就回来了；grain 调强就变成噪点感。
* **边框里侧浮着一条淡带、没贴住线**：还是 `clipToScreen` —— 对*占满显示器*的窗口，轮廓是「边框 ∩
  显示器工作区」，所以底边停在任务栏上方，而不是藏到任务栏后面 8 DIP。
* **把窗口拖出桌面时，光带跳到了屏幕边缘**：以前裁剪对每个窗口都生效，光带的等值线就吸附到显示器
  边框上了。现在只对占满显示器的窗口生效；其它窗口的光永远留在自己的边上，哪怕那条边在屏幕外
  （画布探出去，屏外部分不画）。
* **轮次进行中切插件**：会重新武装一个空的 layer —— 它没看到当前轮次的 `turn/start`，所以光要到
  *下一*轮才回来，不是立刻。
* **`ELECTRON_RUN_AS_NODE` 被全局设了**：DSH 宿主给自己的子进程设了这个变量 —— 插件会把它从 helper
  的环境里摘掉，但你要手工测 helper 的话也得这么做，否则 Electron 会拒绝它的 GUI 参数。

## 只保留英文的小节

下面几节偏实现细节，中文版没有翻，直接看英文原文：

* [Z-order：光属于窗口，不属于桌面](README.md#z-order-the-light-belongs-to-the-window-not-to-the-desktop) —— owned-window 模型、`HWND_HWNDPARENT`、为何不用 `HWND_TOPMOST`
* [Performance](README.md#performance) —— 帧率、熄灭后的残留、对屏幕的成本实测
* [Tuning](README.md#tuning) —— 全部 20+ 个配置键的默认值、范围和含义
* [Verified behaviour](README.md#verified-behaviour) —— 在真实运行的应用上量到的逐项数据
* [Development](README.md#development) —— selftest 用法与本仓库不含开发脚本的说明

## 许可

MIT。英文原文见 [README.md](README.md)。