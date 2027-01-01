# Berry 2.2 Web 布局原理 × ZCode 对齐专项（P6 子计划 · Berry 2.3 实施顺序）

> **文档定位**：由 `berry-2.2-architecture.md` §8 拆分独立（2027-01-01 计划重整），内容保留原 10-Agent Workflow 审计结论与 D1–D17 决策。
> **执行节奏（Owner 2027-01-01 计划重整）**：本专项的大改（布局模式层、宿主/终端生命周期、滚动状态机、Tab 状态入模型）须在 **Berry 2.3** 的 `2.2-W1-07`（Rust 6 大 Presenter）+ `2.2-W3-02`（删 `core-bridge`）之后落到**新的极薄 React 壳**上，避免在即将删除的 `core-bridge/terminal.ts` 与 TS 影子状态上白写两遍。
> **Berry 2.2 内允许先行**：仅限与数据底盘零耦合的纯 CSS/路由/滚动小修（如 `origin/search/Back`、安全区、`overflow-x-clip` 等），不阻塞 2.2 封版。

## 8. Web 布局原理 × ZCode 对齐专项（P6 子计划 · 2027-01-01 Workflow 对抗核验）

> **定位**：作为 P6「Web 极薄 React 呈现壳」的布局子计划；不改变 `berry-2.2-architecture.md` 的 §3 十二大架构支柱（P1–P12）、§4 四波段 33 项编号与 §5 的 27 项硬指标。**2027-01-01 计划重整后：本专项主体排入 Berry 2.3（在 `W1-07` 极薄壳与 `W3-02` 删 `core-bridge` 之后）实施**，Berry 2.2 只做无底盘耦合的小修。
> **审计基线/方法**：2027-01-01 磁盘当前实现（`3e1066b7` 之后）；10-agent Workflow：3 路 ZCode 原理提取 + 5 路 Berry 现状审计并行 → 综合路线 → 对抗式核验；原始 8 份只读审计工件不随仓库提交。
> **编号说明**：本文 D1–D17 是布局专项决策编号，勿与 `berry-2.2-architecture.md` §1.1/§1.3 的弯路 `D-01`–`D-17` 或 §6 的 Owner `#1`–`#11` 混淆；铁律 `L-01`–`L-17` 以总纲 §1.2 为准。文中 `C1`/`C2`/`P-3`/`G2` 等代号来自未随仓提交的原始只读审计工件，仅作溯源记号，实际验收以本文 DoD 与 `berry-2.2-architecture.md` §4.4 为准。Berry 代码路径省略前缀 `web/src/`；ZCode 参考根目录为 `/Users/murongcheng/code/zcode-research/src/packages/ui/src`（文档在 `src/docs/ui`）。
> **待拍板**：8.9 的布局专项 D1–D17 尚未并入 §6 Owner 已确认 `#1`–`#11`；**必须在 Berry 2.3 本专项开工之前**按 §6 同一流程确认（尤其 D1/D3/D6/D7/D9/D10/D12/D15/D17），不得拖到 Wave 3 封版前。

### 8.0 与 Berry 2.2 / 2.3 发布火车的挂接

| 布局专项波次 | 排期落点 | 关联现有任务 | 说明 |
|---|---|---|---|
| W0 测基座 | 2.2 尾 / 2.3 初并行准备 | `2.2-W0-05`、`2.2-W2-03` | 可控 matchMedia、真实 router/history、workspace mock 去盲区、解绑死子路由 |
| W1a 路由契约（纯逻辑，可独立先发） | 2.3（零耦合纯逻辑补丁可在 2.2 提前合） | `2.2-W2-03` / 2.3 薄壳 | P0-4 origin/search 吞键/SessionPage 误折叠/supersede 丢子路由 |
| W1b 首帧与 new-tab | **2.3**（`W1-07` 后薄壳） | 2.3 薄壳 | P0-5(b) 首帧 gate、new-tab 路由 key、持久化边界 |
| W1c 历史与返回 | **2.3**（`W1-07` 后薄壳） | 2.3 薄壳 | P0-5(a) push/Back/`leaveWorkspacePage`、P0-3 顶栏安全区/返回、P1-14 焦点所有权 |
| W1d LayoutMode 根因 | **2.3**（`W1-07` 后薄壳） | 2.3 薄壳 | P0-1 单一 mode、P1-1 宽度机制、P1-13 账本入 columns |
| W2 宿主与资源 | **2.3**（`W3-02` 删 `core-bridge` 后） | 2.3 薄壳 + Rust terminal 契约 | P0-2 稳定宿主、terminal registry/`reattachKey`/释放（协议在 Rust/Hub 侧统一，不再改待删的 `core-bridge/terminal.ts`）、P0-6 余下 |
| W3 滚动 | **2.3**（`W1-07` 后薄壳） | 2.3 薄壳 | P0-7 滚动生命周期、P0-8 自动跟随裁决、P1-6/P1-11/P1-12 |
| W4 同构 P1 | **2.3**（`W3-02`/换核后） | 2.3 薄壳 | tab strip/浮层/active 门控/ARIA/设置覆盖/nested-scroll 等 |
| W5 P2 + 决策收口 | **2.3 收口**（开工前先拍板 D1–D17） | 2.3 专项 | P2 打磨与 D1–D17 落档，不拖到总封版前 |

---

### 8.1 核验裁决总览

#### 8.1.1 裁决统计

| 编号 | 原标题 | 裁决 | 一句话理由（详见本文 §8.2–§8.4 与总纲 §2） |
|---|---|---|---|
| P0-1 | 单一布局模式层 + 被覆盖根壳 | **采纳，修正 6 处** | 证据全部为真；但 `/sessions` 索引 main 并非可见缺陷；resolver 公式与“拖侧栏不翻转”原则自相矛盾；迁移清单混入非布局探针；DoD 的 rg 过宽；iPad vs 触屏笔电判据冲突；首帧 null 猜测会真 mount/unmount |
| P0-2 | 稳定工作台宿主 + keep-alive 所有权 | **采纳，改 2 处设计** | 证据为真；hub 身份方案应改 `reattachKey`（hub 契约“ids stay server-generated”）；unmount 不 disconnect 必须补 owner 过期/断连策略，否则 socket/PTY 无界泄漏；`closeTab` 释放需 store 事件桥 |
| P0-3 | 窄屏整页顶部 chrome 所有权 | **采纳，补 3 项遗漏** | 证据为真；补 docked aside 顶边安全区、page 模式 `SidebarShowButton` 压页、焦点所有权（拆 P1-14） |
| P0-4 | 路由↔状态对账契约 | **采纳，修正 3 处** | 证据为真（`origin=chat`、legacy 副作用、merge 丢意图、search 整体替换均已源码确认）；SessionPage 是 5 处不是 4 处；TanStack search 语义已读源码确认；建议把一次性意图迁出 URL |
| P0-5 | 历史语义 + new-tab key + 首帧 | **采纳，修正 2 处** | 证据为真（全仓 0 个 popstate 监听；但 TanStack 已处理 popstate，effect 1 已能响应 Back，不需要自建 window 监听）；首帧闪烁只在非 new-tab 时一帧且实际会 mount 后立刻 unmount（与 P0-2 叠加） |
| P0-6 | collapsed 分端 + width 单 owner + 清理 | **采纳** | 证据全部为真（含 904–964 区间任意 window resize 误收起 docked 面板；每 drag 帧 localStorage 写） |
| P0-7 | 聊天滚动状态生命周期 | **采纳，修正 4 处** | 证据为真；补：键盘 shrink 不产生 scroll（现有测试 1618 是假模拟）；路由恢复只在 `resetScroll !== false` 的导航；隐藏帧同时把 composer inset 归零；display:none 清 scrollTop 是 Blink 行为非全部引擎 |
| P0-8 | 自动跟随单一裁决 | **采纳核心，拆出 1 项降级** | pointer 边界、3 处直写 scrollTo、遮罩锁、scrollend 均成立且有效；但遮罩的 wheel/touch 说法偏重（scrim 不是 viewport 祖先，原生滚不动）；队列发送强制吸底属**行为决策**不是正确性 bug → 降为 D15 |
| P1-1 | 宽度约束机制 | **采纳** | 已核：920–1024 CSS 夹窄使 ARIA/End 失真是真问题；尾帧 holder 已核；`-748` 规则按 C1 是清理项 |
| P1-2 | Tab strip 收缩/溢出 | **采纳** | 内存编译 Tailwind v4 产物确认 `.flex-[1_1_9.75rem]`(idx 29014) 先于 `.shrink-0`(idx 29145) → shrink=0 胜出，60px 死 |
| P1-3 | 统一浮层 primitive | **采纳，修正 1 处** | overview toggle 失效（双 outside pointerdown）已核；`w-72` 被裁只在面板 <292px 才成立，真正问题是 `60vh` 非 dvh + 自动 focus 弹键盘 |
| P1-4 | 子表面按容器宽度 | **采纳** | 证据为真（TerminalTab OR 查询、composer 640、Header 可折行 + work status flex-wrap） |
| P1-5 | active 门控与激活刷新 | **采纳** | 证据为真（3 个 tab 不取 active；FileTab `enabled` 与 active 无关；iframe/Shiki 常驻） |
| P1-6 | Tab 状态入模型 + 滚动时机 | **采纳** | 证据为真（scroll key 无 mode；Changes/NewTab 无恢复；cleanup 依赖 `[sessionId]`） |
| P1-7 | Tab ARIA/焦点/触摸/16px | **采纳** | 证据为真（无 aria-controls/role=tabpanel；激活终端不 focus；hover-only 关闭；14px 输入） |
| P1-8 | 设置页覆盖保活 | **采纳（D12 条件）** | 路由 sibling 确认；补依赖：仅“从会话进入”才保活，深链直达不得强依赖 |
| P1-9 | nested-scroll 契约残留 | **采纳但缩小范围** | **剔除 DiffView:170（Radix Portal，在 `.chat-scroll-y` 外）与 ToolCard:437（3 个调用点全走 `inline scrollable`，非 inline 分支不可达）**；补：`.chat-scroll-y *` 同时隐藏了所有横向内滚动条（代码块/表格/mermaid） |
| P1-10 | 清理死路由/双实现/测试迁移 | **采纳** | 2327 行死页面 + 无 Outlet + 死 Provider 已核；补：workspace.ui.test 大量 mock（router/terminal）造成盲区 |
| P1-11 | composer 停靠带边界与安全区 | **采纳，修正 1 处** | inset 过宽/展开整屏/底安全区缺均核真；`hidden max-sm` 与“整页面板重叠”说法偏重（641–919 是 24rem 侧 sheet，且 page 打开时 chat 整体隐藏）→ 降小项 |
| P1-12 | 根壳永不滚动 | **采纳但缩窄** | **“new session/browse/share 依赖 document 滚动”不成立**（三者均已有 `app-scroll-y`）：只剩 login/错误页/索引/空态；原则仍成立，工作量小得多 |
| **P1-13（新）** | Bot ledger 第三侧表面 | **新增（重大遗漏）** | `SessionChatView.tsx:666` `sm:pr-[452px]` + `BotLedgerSheet` `sm:w-[440px]` fixed z-50：1400 视口 docked 工作台 + 账本 → chat 内容仅 ~40px，账本还盖住工作台栏；640–919 无断点适配。全 8 份报告未提 |
| **P1-14（新）** | 页面接管/面板焦点所有权 | **新增（重大遗漏）** | `overlayOpen` 置 chat `hidden+inert` 后焦点落 body，打开不迁移、关闭不还原；ZCode `RootWorkspaceContent` 明确写“exit 后恢复交互与焦点” |

#### 8.1.2 ZCode 引用勘误（原则成立，路径/行号需修）

- `WebRemoteControlMobileShell.tsx` 在 `Z: src/WebRemoteControlMobileShell.tsx`（顶层），**不是** `web-remote-control/WebRemoteControlMobileShell.tsx`；所引行号 17–57 / 114–143 / 172–196 / 190–241 均对得上。
- `docs/ui/*.md` 在 `/Users/murongcheng/code/zcode-research/src/docs/ui/`，不在 `packages/ui/src`；写作 `ZC: docs/ui/...` 更准确。
- `v4/timelineScrollAnchor.ts` 实为 306 行，`resolveFollowingAfterScroll`:57、`anchorActionAfterContentChange`:71、`reconcileFollowingForContentAnchor`:169（综合路线 写作 51-65 / 99-100 / 154-197，属行号漂移，原则无误）。
- `lib/chatSessionScrollMemory.ts` 核真：state 含 `wasPinnedToBottom`（:1-7）、LRU 200（:12）、key=`workspace::pane::session/task`（:40-66）。
- `docs/ui/chat-scroll-bottom-pinning.md:35-70`、`docs/ui/conversation-prompt-scroll-focus.md` 核真（enqueue 不触发、queue send-now 触发）。
- `styles.css:40-57` 的 `compact-web` 是 custom-variant（`width < 40rem` 且根无 desktop 平台类），不是“根节点 data 标记”；原则同向。
- `app-shell/animatedSidePanePanelModel.ts:55-115` 核真（pane min 240 / default 45% / `shouldRenderPreviewPaneHeavyContent`）。
- `terminal/sidePaneTerminalSessionRegistry.ts:151-218` 核真（registry + `attachDom/detachDom/releaseByPredicate/releaseStaleOwner`）。
- `side-pane-full-view/CONTRACT.md` 核真；且文档明确 **普通 Web/手机不提供 full-view 入口**（P2-7“本轮不做”理由更硬）。
- 未逐行复核：`lib/mobileTextInput.ts`（已抽查：767+coarse 仅管输入文本尺寸）、`workspaceSidebarResizeState.ts`、ZCode tooltip 部分（以 Berry 侧证据为准）。

---

### 8.2 已对齐原则（核验通过，保留不返工）

| # | 原则 | Berry 核验证据（已回读） |
|---|---|---|
| A1 | 会话只有一个纵向滚动根；根/文档在会话页不参与滚动链 | `HappyThreadView.tsx:855-860`；`index.css:439-445`（`:has(.chat-scroll-y)` 根锁定）；`index.css:447-452` |
| A2 | 工作台每个 Tab 唯一滚动根（`.app-scroll-y`） | `FilesTab.tsx:423`、`FileTab.tsx:445`、`ChangesTab.tsx:198`、`NewTabPage.tsx:216` |
| A3 | 用户滚动优先；被动增长不抢滚动/不杀惯性 | `HappyThreadView.tsx:181-206,250-264`；`HappyThreadEffects.tsx:114-139` |
| A4 | 离底停跟随、回底按钮、显式定位先退跟随 | `HappyThreadEffects.tsx:162-192`；`HappyThread.tsx:943-1005` |
| A5 | 前插/宽度重排锚点补偿；关闭浏览器自身 scroll anchoring | `HappyThreadView.tsx:220-243`；`HappyThreadHelpers.tsx:330-373` |
| A6 | 内层滚动盒手势豁免（`data-berry-nested-scroll` + `berry-inner-scroll` 成对） | `HappyThreadHelpers.tsx:128-136`；`ToolMessage.tsx:528-529`；`ToolCard.tsx:434-437` |
| A7 | composer 高度测量写 CSS 变量预留（方向对） | `FloatingComposerLayer.tsx:14-39` → `HappyThreadView.tsx:860` |
| A8 | 隐藏/覆盖面 `inert` + `aria-hidden`；不卸草稿/外壳 | `SidePaneHost.tsx:186-191,212-219,276-282` |
| A9 | 窄屏工作台 = 正常文档流整页（非 fixed/portal/backdrop） | `SidePaneHost.tsx:209-228`；`workspace.ui.test.tsx:351-405` |
| A10 | 动态视口高度链 + `viewport-fit=cover` + 顶部安全区单 owner（Berry 领先） | `web/index.html:5-8`；`useViewportHeight.ts:17-55`；`StatusStack.tsx:36-52` |
| A11 | 停靠宽度地板模型（`clamp(0px, calc(100% - 424px), width)`） | `SidePaneHost.tsx:195-200` |
| A12 | 停靠前容器实测 + 视口/屏幕兜底 | `SidePaneHost.tsx:249-262`；`SessionFilesPanel.tsx:66-89` |
| A13 | 侧栏拖拽 + 键盘 + ARIA + 持久化 | `useSidebarResize.ts:65-120,151-156` |
| A14 | Tab 模型（5 类、单例、new-tab 原地替换、关闭落邻居、最近关闭 8、overview 键盘） | `store.ts:416-618`；`SidePaneTabBar.tsx:103-183`；`TabOverviewPopover.tsx:121-200` |
| A15 | 终端不持久化 + host DOM 移动式保活（半套，见 P0-2） | `store.ts:210-212,255`；`terminalRegistry.ts:1-66` |
| A16 | 工作台 URL 深链/外部 Back 应用 store（Berry 领先，需补纯/互逆，见 P0-4） | `routeSync.ts:35-100,162-175` |
| A17 | NewTab 容器查询分列、工具栏 shed、聊天输入 16px、IME guard、终端紧凑键盘含底安全区 | `NewTabPage.tsx:216`；`SessionListView.tsx:890`；`HappyComposerView.tsx:817-818,1102`；`index.css:12`；`TerminalTab.tsx:525` |
| A18 | 浮动 composer 外壳指针透传；LRU 50 与持久化清洗；skip link/landmark/非 fixed 状态列 | `FloatingComposerLayer.tsx:45`；`store.ts:163-252,644-663`；`router.tsx:412-508` |

---

### 8.3 最终修正版 P0（正确性架构）

> 每条：**核验裁决 → 证据（已回读）→ 修正 → 改法与依赖 → 验收（能抓回归）**。

#### P0-1 单一布局模式决策层（LayoutMode）与被覆盖的根壳

**裁决：采纳 P0；修正 6 处（a–f）。**

**证据（已回读，全部成立）**
- 多套探针并存：`SessionFilesPanel.tsx:9-17`（1200 mql / screen≥1024 / `(hover:hover) and (pointer:fine)` / `maxTouchPoints===0` / UA 正则）、`:27-64`、`:66-89`（只订阅 mql+pointer 的 change）；`SidePaneHost.tsx:172,242-262`（再次 UA + 容器实测 + `containerWidth===null` 信任 mql）；`router.tsx:29,315-316`；`tailwind.config.ts:7-15`（split 920）；`index.css:823-832`（`100vw−424`）；`useNarrowViewport.ts:3`（640，却被 `SessionHeader.tsx:224-228` 注释成 “below the split breakpoint”）；`TerminalTab.tsx:70`（640 **OR** coarse）；`routes/settings/layout.tsx:30-47`（`lg:`=1024）；`reasoning.tsx:104`（`window.innerWidth < 768`，非响应式快照）；`useLedgerDesktop.ts:9`（640）；`ScheduleTimePicker.tsx:49,329`；`usePlatform.ts:73,86`。
- 触屏笔电/平板被否决：`SessionFilesPanel.tsx:35-38`（`maxTouchPoints===0`）+ 测试固化 `SessionFilesPanel.test.tsx:87-93`；UA 正则 `:17` 含 iPad 无 Macintosh → iPadOS 桌面站点漏判（C2 合并成立）。
- 断层：641–919px 根壳单栏（`split` 920 隐藏 nav → main flex），但 Header/作曲家/终端按 640 或桌面渲染；920–1023 会话分栏但设置 `lg` 单栏。均为真。

**修正（推翻/收缩 综合路线 的 6 点）**
- **(a) `/sessions` 索引 main 不是可见缺陷**：`router.tsx:419` nav 为 `w-full shrink-0`，main `flex-1 min-w-0`（:497）→ main 实得宽度 0，只是 DOM 里多一个空节点。从 P0-1 的“缺陷证据”里剔除，降为顺手条件清理（`mobileShell && isSessionsIndex` 时 main 不渲染）。
- **(b) resolver 公式与原则 P-3 矛盾**：P-3 写“停靠判定不被拖侧栏触发翻转”，但 P0-1 公式 `dockable = ... && mainWidth >= 744` 的 mainWidth 恰随侧栏拖拽变化：1400 视口侧栏拖过 472px 即 docked→page（并卸载 TerminalTab → 杀 PTY），拖回又回 docked。修正：**dock 判定主输入 = `shellKind + viewport + 持久化 sidebar/pane 宽度`（纯函数），拖拽期间冻结形态、pointerup 提交后再评估**；容器实测只用于“桌面站点手机/嵌入 WebView”校正（`shellKind==='mobile-web'` 时强制 single/禁 dock，容器严重不符时也可降级 single）。桌面窄容器（viewport<dock 阈值）维持 page-in-main 或自动收起面板，由 viewport+偏好决定，不随拖拽中间帧翻转。
- **(c) 迁移清单混入非布局消费者**：`ShareTurnDialog.tsx:729-733`（分享图导出宽度几何，不是页面布局）、`useTheme.ts:82`（iOS theme-color UA）移出；`ScheduleTimePicker.tsx:49,329`、`usePlatform.ts:73,86` 属**输入模态**（只决定键盘/焦点/16px），由 `inputMode` 输出消费；`reasoning.tsx:104` 的 `innerWidth<768` 是组件内部紧凑档，改为组件自身测量/`compact` 输出，不得再挂 `window.innerWidth` 快照。
- **(d) shellKind 判据要区分 iPad 与触屏笔电**：D9-A“触屏笔电允许 dock”不能顺带把 iPadOS（Macintosh+touch）判成桌面——否则 1366px iPad Pro 带触控板会 dock，与 C2“iPad 单栏”冲突。规则：Macintosh UA + `maxTouchPoints>1` → 判 **tablet-web**（single，不参与 dock；真实桌面 Windows 触屏笔电 UA 是 Windows + 触屏 → desktop-web，可 dock）。测试矩阵必须钉住这两个设备。
- **(e) 首帧必须等实测**：`SidePaneHost.tsx:262` `containerWidth===null || >=904` 在容器 800 时会**先以 docked 渲染整棵 aside（子组件挂载、effect 跑、TerminalView 可能 connect），useLayoutEffect 设 800 后同步重渲卸载**——虽不 paint，但已发生 mount+unmount（真实释放 PTY；`workspace.ui.test.tsx:407-445` 的 `waitFor` 掩盖了它）。修正：`wide` 要求 `containerWidth !== null` 且满足阈值（或 layout provider 提供同步初始测量），首帧不渲染 docked。
- **(f) DoD 的 rg 过宽**：`prefers-color-scheme`、`prefers-reduced-motion`、`display-mode: standalone`、输入模态的 coarse 查询是合法局部 matchMedia；DoD 改为：**“布局模式/停靠/单栏/断点”类 matchMedia、UA、screen、touch 否决只在 `web/src/layout/*` 命中**，白名单外 query 必须注释用途。

**改法（收敛后）**
1. 新建 `web/src/layout/`：`constants.ts`（`SINGLE=920`、`DOCK_MIN_VIEWPORT=1200`、`CHAT_MIN=420`、`HANDLE=4`、`PANE_MIN=320`、`PANE_DEFAULT=480`、`PANE_MAX=900`、`SIDEBAR_MIN=280/SIDEBAR_MAX=600/SIDEBAR_DEFAULT=420`、`COMPACT_TIER=640` 只作 resolver 子档）；`detectShellKind.ts` → `'desktop-web' | 'tablet-web' | 'mobile-web' | 'telegram'` + `inputMode` + 平台排除（compact-web 只排除桌面平台）；`resolveLayoutMode.ts`（纯函数，按上面 (b)(d) 输入输出 `{mode:'docked'|'page'|'single'|'boot'（未测量前）}`）；`LayoutModeProvider`（一次 mql 订阅 + 根壳一个 RO + `<html data-layout-mode data-shell-kind data-input data-compact>`）。
2. 消费方：`router.tsx`（SessionsLayout 只读 mode；`/settings` 用 mode 而非 `lg:`）；`SidePaneHost.tsx`（`wide = mode==='docked'`；删 `:172` UA）；`SessionFilesPanel.tsx`（导出迁 layout；删 touch 否决；screen 不参与）；`useNarrowViewport` 改读 `mode.compact`；`SessionHeader.tsx:224-242`（a11y focus 用真实单栏判据）；`HappyComposerView`（输入 16px 用 inputMode；工具栏 fit 用自身测量，见 P1-4）；`TerminalTab.tsx:70`（见 P1-4）；`useLedgerDesktop`（见 P1-13）；`ScheduleTimePicker`/`usePlatform` 读 `inputMode`。
3. 根壳 CSS 只消费 `data-layout-mode`/`data-shell-kind`；删除 `index.css:823-840` 的宽度二次夹（见 P1-1）。

**依赖/风险**：`router.tsx`、`SidePaneHost.tsx` 是并行开发热点，需先对齐在途改动；先落纯函数+表驱动测试，再逐 call site 迁；D9/D10/D11/D16 必须先拍板（阈值只能一套）。

**验收（能抓回归）**
- `layoutMode.test.ts` 表驱动：`shellKind × viewport(640/641/919/920/1023/1024/1199/1200/1327/1328/1400) × sidebarWidth(280/420/600) × paneWidth(320/480/900) × inputMode` → 断言 mode/columns/history 策略；**新增两行钉死**：Windows 触屏笔电 1440 → docked；iPad Pro 1366（Macintosh+touch）→ single；iPhone 桌面站点 980/1024（Macintosh+touch）→ single。
- 拖侧栏跨阈值：1400 视口连续 pointermove 420→600→420，断言 mode 拖拽全程不变（pointerup 后才重评），`TerminalTab` mount 次数=1。
- 首帧：容器实测 800、mql 1200 → 首 render 不得出现 `data-workspace-pane="docked"`（render 计数 spy，不靠 waitFor）。
- 真实根壳：`/sessions` 索引在 single 不渲染 main；`/settings` 在 919/920 与 1023/1024 翻转与会话一致（不 mock 路由）。
- 640–919：`SessionHeader` 的 a11y focus 生效（当前 640 断点失效）；作曲家/终端在该区间不渲染桌面形态。
- e2e：412×915、980×800 desktop-site UA、1280×800、1440×900、iPad 1366×1024；断言 `data-layout-mode` 且 `documentElement.scrollWidth <= innerWidth`。

---

#### P0-2 稳定工作台宿主 + keep-alive 资源所有权（终端身份/释放）

**裁决：采纳 P0；修正 2 处设计（hub 身份、owner 生命周期），补 1 个依赖（store→registry 桥）。**

**证据（已回读，全部成立）**
- 换根卸载：`SidePaneHost.tsx:173-205`（`<>handle, aside`）vs `:212-228`（`<div page>`）；`content`（:144-170）两分支各渲染一次 → `effectiveWide` 翻转（窗口跨 1200 mql/容器跨 904/拖侧栏/首帧测量）即整棵 Tab 子树卸载重建。`FilesTab`/`ChangesTab`/`FileTab` 的本地 state（搜索词、source、displayMode）与滚动全在子树内 → 一并清零。
- 终端资源在组件：`TerminalView.tsx:37-135`（xterm/fit/canvas 创建；`:118-126` cleanup dispose）；`TerminalTab.tsx:262-269`（unmount → `releaseTerminalHost`）、`:336-343`（unmount → `disconnect()` → `useTerminalSocket.ts:235-242` → `CoreTerminalClient.close()` → `closeSocket(true)` 发 `terminal.close`，hub 杀 PTY）；registry 仅保 host+**脱文档** stash（`terminalRegistry.ts:12-28`）。
- 隐藏终端仍 connect/误 fit：`TerminalTab.tsx:316-325`（`handleResize` 不看 active；`connectOnceRef===false` 即 connect）；`TerminalView.tsx:79-85,128-131`（RO/mount rAF 无条件 fit→onResize，0 尺寸也报 cols/rows）；`TerminalView` 挂载在 `display:none` 的 Tab body 里（`SidePaneHost.tsx:153-156`），stash 为 detached 节点也会触发 RO 0 尺寸 fit。
- 身份：`core-bridge/terminal.ts:455-473` `sendOpen` 只发 `{sessionId, cols, rows, reattach:true}`，**不带任何 id**；`terminalIdHint`（`:189`）只在 `requestedTerminalId` getter，从未发送；hub `rust/crates/berry-hub/src/terminal.rs:462-489` 在 `running && session_id== && owner==principal && detached_at_ms.is_some()` 里 `max_by_key(last_activity_ms)` 选一个——两终端并发重连/刷新恢复时可能对调 PTY。hub 文档 `:43-49` 明确“**ids stay server-generated: a page never names the terminal it comes back to**”，且断线后 PTY 保留 10 分钟（sweeper）。
- 刷新语义相反：`store.ts:210-212,254-258` terminal 不持久化；但断线 hub 留 PTY 10 分钟 → 刷新即孤儿（直到 sweeper）；而切会话/换根却主动 `terminal.close`。
- 清理：`store.ts:644-663` LRU 超 50 只 `stores.delete` 不释放；`disposeWorkspaceStore`（`:665-667`）生产无调用者（rg 仅测试）；`sessionWorkspacePaths`（`:264-271`）只增不减；`reopenClosed`（`:597-618`）不走 `findSingletonTab` → 可重复 Files/Changes/File；`parsePersistedWorkspace`（`:240`）只对 file 去重。

**修正**
- **(a) 不要“客户端指定 terminalId”**：改 **`reattachKey`**——客户端为每个 terminal Tab 生成稳定 opaque key，`terminal.open` 携带 `reattachKey`；hub entry 记录它，reattach 时 `reattachKey == && session_id == && owner == && detached` 精确匹配（无 key/找不到再回退“最近活动”或新建，保持向后兼容），`terminalId` 仍服务端生成。同时服务：同页并发重连（网络闪断两终端）、未来 D7-A（刷新恢复）。
- **(b) unmount 不 disconnect 必须配 owner 生命周期**：若 `TerminalTab` 卸载只 detach、不关 socket，则切会话 A→B 后 A 的 socket/PTY 永久活着（hub 只在**连接断开后** 10 分钟回收）→ 无界泄漏。registry entry 需带 `{owner:{sessionId, clientNamespace}, detachedAt, wsConnected}`：
  - 显式关 Tab / closeOther / closeAll / 会话删除 → 立即 `release`（发 `terminal.close`）；
  - 因会话切换或宿主换根导致的 detach → **只断开 socket**（不发 close；hub 保留 PTY 10 分钟并标 detached，按 `reattachKey` 回来）或进入 owner 闲置超时（如 10 分钟）后 release；禁止“既不断 socket 也不超时”的中间态；
  - `pagehide` 按 D7 二选一（B：显式 close；A：靠 hub 10 分钟 + 持久化 reattachKey）。
- **(c) store→registry 释放桥**：`closeTab/closeOtherTabs/closeAllTabs` 在 `store.ts`，不能直接 import registry（避免环依赖）；做成 store 变更订阅/回调（`onTabClosed` 或 workspace 层订阅 `tabs` diff → `releaseTerminalsForMissingTabs(snapshot)`），并让 LRU 淘汰、`disposeWorkspaceStore` 调同一套清理（同时删 sessionStorage key、删 `sessionWorkspacePaths` 项、释放 registry、清该会话 chatScrollMemory）。
- **(d) 首帧 docked 猜测**由 P0-1(e) 修；否则首帧已产生一次 mount/unmount。

**改法（落地顺序）**
1. `SidePaneHost` 抽 `WorkspacePaneFrame`：同一 `<aside data-workspace-pane>` 元素树位置不变，mode 只切 class/style（docked：`shrink-0` + width clamp；page：`flex-1 w-full`；chat 列 `hidden/inert` 保持）；handle 作为条件兄弟；`content` 恒定 keyed 位置。
2. `terminalRegistry` 升级为资源所有者（API 至少 `acquire(tabId,{sessionId,reattachKey}) / attachDom(tabId,wrapper,visible) / detachDom(tabId) / fit(tabId) / focus(tabId) / release(tabIds) / releaseBySession(sessionId) / releaseStaleOwner(now)`）；xterm/fit/addons/socket 创建从 `TerminalView`/`useTerminalSocket` 移入 registry；`TerminalView` 变纯渲染容器（或保留 xterm 但由 registry 持有实例）。
3. 可见性门控：`visible = active && expanded && session.active` 才 fit/onResize/focus/首次 connect；首次 connect 延后到可见且拿到非零尺寸；`attachDom` 后显式 fit 一次。
4. `reattachKey` 协议（**在 Berry 2.3 极薄壳 + Rust `berry-client-kernel` / Hub `terminal.rs` 上实现，不再修改待 `W3-02` 删除的 `core-bridge/terminal.ts`**）：薄壳终端适配器 + `store.makeTab` 生成稳定 key；hub entry 记录 `reattachKey` + reattach 精确匹配（找不到再回退最近活动）+ 测试。
5. 单例规范化：`reopenClosed` 先 `findSingletonTab`（存在则激活合并）；`parsePersistedWorkspace` 对 files/changes 去重；所有入口走同一 `normalizeWorkspaceTabRequest`。
6. 上限与诊断：terminal 数量上限 + LRU 释放最久未激活；registry 暴露 counts 到诊断面；file 预览上限可选（D13）。

**验收（能抓回归）**
- `workspace.ui.test.tsx`：不要只 mock `TerminalView` 为 div 后数 mount；用带 `useEffect(()=>{mounted++},[])` 的假 TerminalTab 断言 `wide↔page` 切换和 A↔B↔A 会话切换时 `mounted` 只 +1 且 `release`/`disconnect` spy 未因换根调用；FilesTab 搜索词/滚动与 ChangesTab source 翻转后不丢。
- `terminalRegistry.test`：隐藏挂载不 connect；不可见 RO 不 fit；可见后 fit 恰一次；detach→socket 断开但不发 `terminal.close`；超时后 release；显式 closeTab 发 `terminal.close`。
- hub Rust 测试：两 terminal 同 session+owner 并发 `reattach:true` 各带不同 `reattachKey` → 各回原 PTY；无 key 时回落旧行为；不同 owner 不串。
- 清理：删除会话 / LRU>50 / notFound / merged / 关闭 tab → store+sessionStorage+registry 全清；恢复含已删 session 的持久化 tab 被丢弃；Files 关→重开→overview 再重开旧记录 → 仅 1 个 Files。
- 刷新（D7-B）：pagehide 后无孤儿 PTY（hub registry 断言）；D7-A：刷新后按 reattachKey 回原 PTY。

---

#### P0-3 窄屏整页接管的顶部 chrome 所有权（safe-area + 显式返回 + 边缘 chrome）

**裁决：采纳 P0；补 3 项遗漏（docked 顶边、page 模式 `SidebarShowButton`、焦点→P1-14）。**

**证据（已回读）**
- `overlayOpen` 时 chat 列 `hidden` + `inert`：`SidePaneHost.tsx:268,276-282`。唯一顶部安全区消费者 `SessionHeader.tsx:496` 随列隐藏；`StatusStack.tsx:36-52` 只写 `--route-safe-area-top` 不做 padding。
- page 顶栏 = `SidePaneTabBar.tsx:262-266`（`h-12 ... px-1.5`，无 `env(safe-area-inset-*)`；`index.html:7` 有 `viewport-fit=cover`）。
- 无显式返回：唯一收起入口 `SidePaneTabBar.tsx:384-396`（`h-8 w-8` `PanelCollapseIcon`，aria-label=workspace.tabs.collapse）；`SessionHeader.tsx:499-517` 返回箭头随 chat 隐藏。
- 底部安全区：仅 `TerminalTab.tsx:525`；`FilesTab.tsx:423`、`FileTab.tsx:445`、`ChangesTab.tsx:198`、`NewTabPage.tsx:216` 无；chat 作曲家 `HappyComposer.tsx:600` `pb-0`(iOS PWA)/`pb-3`、`HappyComposerView.tsx:808-809` 无 `env(safe-area-inset-bottom)`；`FloatingComposerLayer` 也无。
- **遗漏 1（docked 顶边）**：docked 分支 `aside`（`SidePaneHost.tsx:186-203`）顶边 = `main` 顶部，不消费 `--route-safe-area-top`；iPad PWA 等 `env(safe-area-inset-top)>0` 的宽屏场景，aside 的 tab 栏与 chat 的 SessionHeader 不在同一水平带。
- **遗漏 2（page 模式边缘 chrome）**：`SidebarShowButton`（`SidebarToggle.tsx` + `index.css:868-880` `absolute top:50% left:0 z-20 w-9 h-12`，类 `hidden split:flex`）在 `?sidebar=hidden` 且 viewport≥920 的 page 模式下浮在页面左中（压在文件树/代码行上）。它是 `main` 级 chrome，不受 chat `hidden` 影响。
- **遗漏 3（焦点）**：见 P1-14。

**改法**
1. `SessionWorkspaceLayout` 层单 owner：`--route-safe-area-top` 由 layout 按“当前最顶可见层”消费——chat 可见时 `SessionHeader` 消费（现状），page 时 page 顶栏消费；docked 时让 `SessionHeader` 与 aside 的 tab 栏共用同一 top 高度（例如 aside `pt-[var(--route-safe-area-top)]` 且 `SidePaneTabBar` `h-12` 不变，或两者同处一条 flex 顶带）。**不双计**：同一时刻只有一个元素消费该变量。
2. `SidePaneTabBar` 增加 `variant="page"`：显式 `ArrowLeft` 按钮（本地化 aria-label “返回会话/聊天”，调用统一 `leaveWorkspacePage()`（P0-5））；标题显示当前 session 标题（从 store/session 取，不依赖被隐藏的 SessionHeader）；折叠图标保留在 docked 语义。`SidePaneHost.tsx:107` 过时注释删。
3. 底部安全区：page 容器（scroll root **外**）统一 `pb-[env(safe-area-inset-bottom)]`，使滚动视口底边止于 home indicator 之上；composer 层在 `FloatingComposerLayer` 统一 `padding-bottom: env(safe-area-inset-bottom)`（计入 `--berry-composer-inset`，见 P1-11）。各 Tab 滚动根无需各自重复。
4. page 模式下 `SidebarShowButton` 不渲染（或并入 page 顶栏左侧，与返回按钮合并为同一导航控件）；docked/single-chat 保持现状。

**验收**
- `workspace.ui.test.tsx`：overlay 下 page 顶栏含 `--route-safe-area-top` 消费（class/style）；存在 return 按钮，点击 → `collapsed=true`、chat 移除 `hidden`/`inert`；StatusStack 有 banner 时不双计。
- docked：注入 `--route-safe-area-top: 24px` 断言 aside 内容起点与 SessionHeader 顶部对齐。
- page 模式 + `?sidebar=hidden` + viewport 1000：`SidebarShowButton` 不存在（或在顶栏内）。
- 底部安全区：page 容器/composer 层消费 env（静态 class 或 env mock）；iOS PWA 手测（刘海/home indicator）。
- 真机/PWA：page 顶栏不被状态栏覆盖；最后一行不被 home indicator 遮挡。

---

#### P0-4 路由↔工作台状态对账契约（纯解析、互逆、单义字段、search 合并）

**裁决：采纳 P0；修正 3 处（navigate 计数、意图字段迁出 URL、TanStack search 语义已核实）。**

**证据（已回读，全部成立 + 源码级确认）**
- `origin=chat` 伪造：`routeSync.ts:148`（`active.mode === 'file' || active.origin === 'chat'`）；`FilesTab.tsx:267`、`NewTabPage.tsx:88`、`ChangesTab.tsx:142-148` 只传 `mode:'file'`（不传 origin），合法 chat 来源只来自 `SessionChatView.tsx:438-444`。`useAppGoBack.ts:59-79` 据 URL `origin` 决定回 chat 还是 `/files`；`FileTab.tsx:223` 用它当 `pureBrowseMode`。
- 解析不纯/不互逆：`routeSync.ts:49-66` 无 `tab` 时读并**移除** legacy `berry-files-tab`（`store.ts:148-156`），默认 Changes；投影永远写 `tab=directories`（`:126-129`）；`SidePaneHost.tsx:71` 每次 location 变化都 `consumeLegacyPreference:true`。`parseWorkspaceLocation:69-92` 不校验 path（`isValidWorkspacePath` 只在 `store.ts:196` 恢复时用）→ 非法 path 本次可开、刷新消失；空 path 返 chat 但 URL 仍 `/file`。
- 单例合并丢意图：`store.ts:434-445` 只合并 files.query/changes.source，不更新 file 的 `mode/origin`，不清旧 query（file 同 path+staged 命中后沿用旧 mode/origin）。
- search 整体替换：已读 TanStack `router-core/dist/esm/router.js:1141-1146`：`search` 传对象时 `functionalUpdate(dest.search, search)` 直接整体替换；`SidePaneHost.tsx:90-96` 传 `search: projection.search` → 吞掉 `outline/messageId/messageQuery/pendingRequestId`（`router.tsx:818-832` schema）及 `sidebar=hidden`（后者靠 `router.tsx:317-330` 事后再补）。另：child route 的 `validateSearch`（`router.tsx:836-910`）返回 `{tab,query}` 等**不会**裁父字段（`router.js:1015-1017` Object.assign 累加）→ 不是 schema 问题，纯粹是 navigate 替换。
- SessionPage 导航：**5 处**而非 4 处——`SessionPage.tsx:453-458`（解析 session id 后 replace）+ `:712-719, :721-728, :730-741, :743-750`（4 个 consume handler：outline / pending / message / searchTargetDismissed），全部 `navigate({to:'/sessions/$sessionId', replace:true, resetScroll:false})` 不带 search → 若在 `/files` 上触发，effect 1 见 chat intent → `collapsePanel()`（`routeSync.ts:162-165`）。
- supersede/merged：`router.tsx:560-592` 只带 `sessionId` → 子路由（`/files`）与工作台 search 丢，旧 store 留缓存。
- 路由级 scrollRestoration 双轨：`router.tsx:1102-1103` + `lib/scrollRestorationKey.ts:19-40`（条件详见 P0-7）。

**修正与改法**
1. `routeSync.ts:148`：只按 `active.origin === 'chat'` 投影；`FileTab.pureBrowseMode = tab.mode === 'file'`；`useAppGoBack` file 分支继续看 URL `origin`（修后单义）或直接看 store tab；`origin` 只来自 chat 链接。
2. 解析去副作用：`consumeLegacyPreference` 从 `parseWorkspaceLocation` 删除，改为启动一次 `migrateLegacyWorkspacePreferences()`；裸 `/files` 默认与投影一致（`directories`）或路由 schema 缺省规范化并让投影同步；`path` 校验前置（非法/空 → chat intent 并 canonicalize 回 `/sessions/:id`）。
3. **一次性意图迁出 URL 共用空间（推荐）**：`messageId/messageQuery/pendingRequestId` 是“消费一次”的导航意图（ZCode `lib/settingsNavigation.ts` one-shot intent 模型），现与工作台 tab search 共用 URL；建议迁到 `SessionPage` 级一次性 state/`router.history.state`，search 只留 `outline/sidebar`。最低限度：`SidePaneHost` projection navigate 用函数式 `search: prev => ({...onlyWorkspaceKeysFrom(prev), ...projection.search})`；`SessionPage` 4 个 consume handler 只清自己消费的字段（`search: prev => omit(prev,[key])`，不改 pathname）。
4. `store.mergeSingletonRequest`：命中 file 时覆盖 `mode/origin`；files/changes 请求未带 query/source 时显式清空旧值；无法合并的差异按新的稳定 key 开新 tab（key 是否含 mode 需拍板）。
5. supersede/merged 重定向：构造目标 URL 时保留当前子路由后缀（`/files|/file|/terminal`）与工作台 search；迁移/拷贝旧 session store tabs 到新 id（或显式 dispose 旧 id 并把“切新会话默认收 panel”写进文档）。
6. `projectWorkspaceState`/`workspaceTabRouteKey` 与 parse 建立属性测试表（含 new-tab，见 P0-5）。

**验收**
- 属性测试（枚举 variants：files/changes/file diff|file、staged 有/无、origin 有/无、query 有/无、new-tab）：`normalize(parse(project(s))) === normalize(s)` 且 apply 一次后不再触发 project→navigate。
- `FilesTab` 预览 → URL 无 `origin`；`useAppGoBack` 回 `/files?tab=...&query=...`；chat 链接 → `origin=chat` → 回 `/sessions/:id`。
- 在 `/sessions/s1/files?tab=directories` 触发 messageId/outline/pending consume → URL 仍 `/files?...`、`collapsed=false`（**直接断言 navigate 的 search 合并**，不只测 handler 被调）。
- 开合工作台后 `outline`/`sidebar` search 保留；非法 path 深链被 canonicalize；supersede 后子路由保留 + 旧 store 被迁移/释放。
- legacy pref：首次启动迁移一次；之后 parse 不再 removeItem（spy `localStorage.removeItem` 次数 ≤1）。

---

#### P0-5 导航历史语义 + `new-tab` 路由 key / 首帧对账 / 持久化边界

**裁决：采纳 P0；修正 2 处（popstate 实现方式；首帧描述）。**

**证据（已回读）**
- 投影一律 `replace:true`：`SidePaneHost.tsx:84-97`；打开入口只写 store：`SessionChatView.tsx:433-447,464-466`、`useSessionWorkspacePanel.ts:14-27`、`SessionHeader.tsx:604-616`；**全仓 `rg popstate` 0 命中**（App.tsx:400 是 URL 清洗）。
- 结果：手机浏览器 Back 从 `/file` 的 history 直接离开会话（从未 push）；Telegram `App.tsx:222-238` 走 `useAppGoBack`（`useAppGoBack.ts:83-90`）→ 回 `/sessions/:id`（file 还受 P0-4 origin 误判）。
- `new-tab`：`routeSync.ts:22-23`→'chat'；`projectWorkspaceState:104-110`→chat；持久化保存 `collapsed:false` 与 new-tab（`store.ts:335-352,350`）；`setCollapsed(false)` 空 tabs 会造 new-tab（`store.ts:620-626`）；`SidePaneHost.tsx:68-69` 把 new-tab 当 `currentKey='chat'`，`parse('/sessions/id')` 同为 'chat' → `:74` 早退 → 不折叠 → `overlayOpen`（:268）成立 → 窄屏纯 `/sessions/id` 全屏 NewTabPage（逐行推演确认）。
- 首帧闪烁：非 new-tab（files/changes/file/terminal）时 store 恢复 `collapsed:false`，effect 1 是 `useEffect`（paint 后）→ 首帧 `overlayOpen=true` 渲染整页/停靠 200ms 过渡，再折叠；**且该帧内部子树已 mount**（与 P0-2 叠加）。
- 进入会话不恢复“上次展开”：URL 对账即 `collapsePanel()`；无 per-session 展开偏好。

**修正**
- **(a) 不需要自建 `window.popstate` 监听**：TanStack Router 本身监听 popstate 并更新 location；`SidePaneHost` effect 1（:62-81）对 locationKey 变化已把 chat intent 应用为 `collapsePanel()`，projection effect 2 因 `routeIntentKeyRef` 已同步而不会回写（源码推演）。push 落地后浏览器 Back 自动工作。需要补的是：push 时的 `history.state` 标记（区分“由 chat 进入”与“深链直达”）、`leaveWorkspacePage()`（栈顶由 push 而来 → `history.back()`，否则 replace 回 chat）、Telegram BackButton 改调同一 `leaveWorkspacePage()`（先关 page/折叠，再退路由）。注意 push 后默认 `resetScroll:true` → 触发路由 scroll restore（见 P0-7），影响工作台 tab 滚动 owner，需一起设计。
- **(b) 首帧对账**：`getWorkspaceStore(sessionId, initialIntent)` 构造时按当前 location 解析初始 collapsed/active；或 `SessionWorkspaceLayout` `useLayoutEffect` 对账 + gate 渲染（ready 前不渲染展开工作台）。`new-tab` 需要独立 route key：加 URL 表示（`/sessions/$id/new-tab` 子路由或 `?tab=new`），让 `project(new-tab)` 与 `parse` 互逆；或规定 active=new-tab 时持久化写 `collapsed:true`。推荐前者（可分享/可 Back）；**引入子路由时**路由表、`getScrollRestorationKey`、`useAppGoBack` 父路径、测试同步。
- **持久化边界**：sessionStorage 存 `{tabs, activeTabId, dock:{width, collapsedPreference}}`；“页面是否打开”在 page/single 由路由派生、在 docked 由偏好派生；恢复时校验 session 仍存在（P0-6）。

**验收**
- 首帧：`/sessions/s1` + sessionStorage 持久化（4 种 active × `collapsed:false`）→ 首 render 断言无 `workspace-narrow-overlay`/docked 展开（render spy，不靠 waitFor）；new-tab 独立 key round trip。
- 历史（真 TanStack memory/browser history 集成）：`/sessions/s1` → 打开 `/file` → `history.length`+1 → 浏览器 Back（popstate）→ 面板折叠、URL 回 `/sessions/s1`；工作台内切 tab 不增历史；深链直达 `/file` 后 Back 回 `/sessions` 或列表；`leaveWorkspacePage` 的 push/replace 两分支。
- Telegram BackButton 与浏览器 Back 序列一致（list→chat→file→back→chat→back→list）。
- 旋转/断点切换不丢 active tab 与历史条目。

---

#### P0-6 状态模型：collapsed 语义分端 + width 单 owner + 持久化/清理边界 + auto-collapse

**裁决：采纳 P0；维持 综合路线 写法（证据逐条复核为真）。**

**证据（已回读）**
- 单一 `collapsed` 跨两种语义：`types.ts:59-65`、`SidePaneHost.tsx:143,172-229,268`；`useSessionWorkspacePanel.ts:25` `active = !collapsed && tabs.length>0`。
- `width` 双 owner 且每帧写盘：`SidePaneHost.tsx:118`（所有形态都实例化 hook）、`:122-125` 每帧镜像 → `store.ts:631-636` `writeStoredWidth`（每次 `localStorage.setItem`）；hook 自己拖拽时不写（`useSidebarResize.ts:151-156`）→ 每帧写盘责任在 store 镜像；`store.width` 无其他消费者（rg 核过）。常量两处：`types.ts:93-95` 与 `SessionFilesPanel.tsx:19-25` 重复 320/900/480。
- auto-collapse：`SidePaneHost.tsx:129-141` 任意 `window.resize`（高/键盘/方向）立即按 `#session-workspace-chat` 宽度 `<480` 收起并 `setCollapsed(true)`（持久化）。在 docked 且 chat 被 clamp 到 420–424（container 904–964，或 pane 拖到 900）时，**任何 window resize 都把停靠面板收起**；无防抖，无 wide/overlay 守卫、无“仅宽度变化”。
- 清理：`disposeWorkspaceStore`（`store.ts:665-667`）生产 0 调用；LRU（`:657-661`）只 delete；`sessionWorkspacePaths`（`:264-271`）只增不减；`sanitizePersistedTab`（`:163-252`）不校验 session/文件存在。

**改法**
1. 状态拆分：`WorkspaceState = { tabs, activeTabId, recentClosed } + dock:{collapsed,width}（仅 docked 偏好，persist 只存偏好）+ pageOpen 由路由/历史派生`；`collapsedPreference`（可选，按 owner/session，D3）。
2. 宽度单 owner：推荐 `useSidebarResize` 持状态、由 `SidePaneHost` 把 `width` 交给 resolver；**删除 `SidePaneHost:122-125` 镜像与 `store.ts:631-636` 写盘路径**（或 `store.setWidth` 只在提交时调用一次）；仅 `mode==='docked'` 时读写 `berry-files-panel-width` 与渲染 handle；合并常量到 `layout/constants.ts`。
3. auto-collapse 移到壳层 hook：只 `wide && !overlay && !collapsed`；只响应**宽度变化** + **300ms idle 防抖**；用 resolver 的 `chatWidth` 而非全局 DOM id；不监听 chat 自身 RO；不自动恢复；阈值 480 及是否级联收 sidebar 走 D10（推荐本轮不做级联）。
4. 持久化 owner：store 统一读写 + 版本字段 + 一次旧 key 迁移；恢复时校验 session 存在；失效 tab 丢弃。
5. 清理接线：`disposeWorkspaceStore(sessionId)` = 释放 registry + 删 sessionStorage key + 删 `sessionWorkspacePaths` + 清 chatScrollMemory；调用点：会话删除（`SessionHeader` delete 路径）、`SessionDetailRoute` notFound/merged/supersede、LRU 淘汰、`__reset`；`registerSessionWorkspacePath` 在 path 变 null/变更时更新/删除。

**验收**
- 旋转/跨 904/1200：tabs/active 保留，docked 偏好与 page 可见性互不污染；page 打开/关闭不改 `dock.collapsed`。
- 拖拽 100 个 pointermove：`localStorage.setItem` ≤1（spy），`SidePaneHost` 渲染次数 ≤2（Profiler/spy）。
- auto-collapse（fake timers）：连续 resize 300ms 只触发一次；**仅高度变化不收起**（直接钉死现 bug）；窄屏/page 下不触发；docked 904–964 区间 resize 不收起；恢复宽不自动展开。
- 清理：删除/LRU/notFound/merged → store+storage+registry 全清；恢复带已删 session 的 tab 被丢弃。
- D3 若选 workspace 级：同 workspace 两会话共享 tabs、`collapsedPreference` 可配。

---

#### P0-7 聊天滚动状态生命周期（隐藏帧 / 跨会话记忆 / 键盘 / 路由 owner）

**裁决：采纳 P0；修正 4 处（键盘测试语义；路由恢复条件；隐藏帧 inset；引擎差异）。**

**证据（已回读）**
- 窄屏 `display:none`：`SidePaneHost.tsx:268,278` chat 列 `hidden`；`FloatingComposerLayer.tsx:18-33` RO 量到层高 0 → `--berry-composer-inset: 0px`（复显再量，另一处几何抖动）；Blink 下 `display:none` 的 scrollTop 读 0（WebKit 可能保留——两种引擎都必须防）。
- 隐藏帧毁锚点：`HappyThreadView.tsx:208-243`：flushResize 在 `widthChanged` 时 `restoreScrollAnchor`（0 矩形）→ `:241 captureReadingAnchor()`（`:139-143` 非 following 才捕获）→ `captureScrollAnchor` 要求矩形相交（`HappyThreadHelpers.tsx:330-343`，view→0 返回 null）→ `:242 record(null, scrollTop=0)` 覆盖锚点；`:250-264` 还可能在 0 尺寸下 `scrollToBottomInstant`。`rg scrollTop web/src/workspace` 只命中 Files/File（工作台），聊天无保存/恢复。
- 跨会话无记忆：`SessionChatView.tsx:889-894` `key=thread-${id}` 重挂；`HappyThreadEffects.tsx:195-253` 重置全部状态 + `:255-315` 初始无条件贴底。
- **键盘高度不重贴底（且现有测试是假模拟）**：`HappyThreadView.tsx:216-218` viewportDirty 只 `updateScrollbarGutter()`；`HappyThread.tsx:1042-1045` 注释期待 `resize 产生 scroll 事件`。实际：容器变矮时 scrollTop 未被 clamp（旧 scrollTop < 新 max），**不产生 scroll 事件**，跟随者停在新底之上 `Δh`，只有下次内容增长才拉回。现有测试 `HappyThread.mobile-scroll.test.tsx:1618-1636` 手动 `fireEvent.scroll(viewport)`，**不模拟真实 shrink**，抓不到。
- 路由恢复双 owner（条件已核）：`router.tsx:1102-1103` + `scroll-restoration.js:76-99`（capture 监听所有元素、按结构选择器存）、`:115-121`（onRendered；`shouldResetScroll = router.resetNextScroll`；`router.js:68,430`：`resetScroll:false` 令 `resetNextScroll=false`，**整段 restore 被跳过**）。即：带 `PRESERVE_SESSION_SIDEBAR_SCROLL`（`sessionNavigation.ts:1-7`，名为 sidebar 实为 `resetScroll:false`）的导航不竞争；**不带它的导航**（settings→会话返回 `useAppGoBack.ts`、刷新首次 onRendered（初始 `resetNextScroll=true`）、删除会话回列表）会按结构选择器恢复 `.chat-scroll-y` 旧 scrollTop，与 HappyThread 初始贴底/记忆竞争（`OnRendered` 用 root Match layout effect，晚于子组件 layout effect）。
- 其他：`PRESERVE_SESSION_SIDEBAR_SCROLL` 名/注释误导（实际关闭该次导航的全部滚动恢复）；工作台 Tab 的 `.app-scroll-y` 同样被路由恢复按结构选择器捕获（push 导航默认 resetScroll:true → 可能与 P1-6 的 tab 滚动恢复冲突）。

**改法**
1. 新建 `web/src/lib/chatScrollMemory.ts`（与 ZCode `lib/chatSessionScrollMemory.ts` 同构）：`Map<key,{scrollTop,wasPinnedToBottom,anchor?}>`，LRU 200；key 至少 `sessionId`（D3 后 `workspace::pane::session`）；写入点 = 节流滚动、active→false / overlay 翻转前、pagehide、session 切换前（before-mutation snapshot 读旧 DOM；不要只赌 unmount cleanup）；不写 localStorage（D4 A）。
2. `HappyThread` 挂载恢复：`wasPinnedToBottom` → `scrollToBottomInstant`；否则 pending restore `scrollTop`（rows 就绪后落地，用户输入立即取消）；`HappyThreadEffects:255-315` 不再无条件贴底。
3. 隐藏帧守卫：`HappyThreadView.flushResize` 开头 `if (content.clientWidth===0 || viewport.clientHeight===0) { lastWidth = content.clientWidth; return }`（不 restore/不 record/不 pin）；`HappyThread.handleScroll` 忽略 `clientHeight===0`；`FloatingComposerLayer.apply` 在 `height===0` 时不发布 0（保留旧值或跳过），复显 RO 后重测并在 `useLayoutEffect` 先恢复 inset 再恢复 scrollTop（rAF 二次校正）。
4. 窄屏 overlay：`SessionWorkspaceLayout` 在 `overlayOpen` false→true 前（layout effect / 状态切换 handler）采 scrollTop+atBottom+anchor；true→false 后按记忆恢复。D2-B（保留布局的 `visibility:hidden`）作为后续强化。
5. 键盘/视口高度：`flushResize` viewport 分支记录 `viewportHeightChanged`；若 `following && !hasUserScrollPriority && !blockingRestore` → `scrollToBottomInstant({cancelMomentum:false})`（手指/滚轮按下期间不贴底；变高不主动改变离底者）。
6. 单 owner 收口：要么全局 `scrollRestoration:false` 并在路由用 `useScrollRestoration` 白名单管理（列表/文档类），要么给所有会进入会话/工作台的导航显式 `resetScroll:false` 并由 `chatScrollMemory`/tab hook 拥有滚动；**文档写明**：`.chat-scroll-y` 与工作台 `.app-scroll-y` 的滚动 owner 是应用层，路由恢复不碰；顺手把 `PRESERVE_SESSION_SIDEBAR_SCROLL` 更名（如 `SKIP_ROUTE_SCROLL_RESET`）并修正注释。

**验收（能抓回归）**
- 窄屏 open→滚离底→close：scrollTop/`data-following`/回底按钮保留；跟随者复显首帧已贴底；隐藏期间 anchor 不被 record(null)；`--berry-composer-inset` 隐藏时不发布 0、复显后正确。
- A 离底→B→A：恢复像素（±1）；A 吸底切走并流式新增 → 回 A 贴新底；rows 晚到 pending restore 生效、用户一滚即取消。
- **键盘：真正模拟 RO 把 viewport `clientHeight` 530→280（不派发 scroll 事件）→ 断言跟随者 scrollTop 变成 scrollHeight−280**；手指按下期间不贴底；恢复高度不改变离底者。旧测试保留但补这条。
- 刷新 `/sessions/x`：带/不带 resetScroll 的两种入口，最终落点只由 `chatScrollMemory` 决定（router 集成 + 记录 scrollTop 序列）。
- 会话切换前的快速“滚动后切走”：before-mutation snapshot 读到旧 scrollTop，不被新会话 DOM 覆盖。

---

#### P0-8 自动跟随的单一裁决（scroll intent / pointer 边界 / 遮罩锁 / scrollend）

**裁决：采纳核心为 P0；将“队列发送强制吸底”拆出为 D15 行为决策（不列入 P0 缺陷）；修正遮罩锁的描述与验收方式。**

**证据（已回读）**
- 滚动意图误抓 composer：`HappyThread.tsx:1183-1205` `handleWindowPointerDown/MouseDown` 用 `isInsideViewport(clientX,clientY)`（`:1172-1178`）判定；浮动 composer 层压在视口底部 `SessionChatView.tsx:849,963`（`absolute inset-x-0 bottom-0 z-20`，坐标落在 viewport 矩形内）→ 点发送/长按/输入框拖选都 `armPointerIntent()`（`:1146-1157`，含 `noteScrollInput()` 刷 `scrollInputAtRef`）；触摸在输入框拖选触发 pointercancel → `:1215-1233` `userScrollPriorityRef.until = now + 750ms` → 流式期间不贴底。
- 3 处直写 `viewport.scrollTo` 绕过 `hasUserScrollPriority`：`HappyThread.tsx:995-1003`（初始 settling 分支）、`:1013-1028`（`Date.now()-scrollInputAt > 2000` 启发式 + click 刷新 recency）、`:1046-1061`（layout churn 回正）。`hasUserScrollPriority` 在 `HappyThread.tsx` 只被 import 未调用（rg 核过）；只在 `HappyThreadEffects.tsx:120,133`、`HappyThreadView.tsx:184,250,256,342` 使用；测试 `HappyThread.forward-scroll.test.ts:68-83` 钉的是 `scrollToBottomInstant`。
- 遮罩无声明式锁：`HappyThreadView.tsx:924-932` outline 用 `ThreadSidePanelScrim`（`ThreadSidePanel.tsx:50-62`：`absolute inset-0 z-20` 的 `<button>`，不是 viewport 祖先）+ `ConversationOutlinePanel`（`HappyThreadHelpers.tsx:999-1096`：`aside` 无 focus trap/`aria-modal`/焦点归还，打开不聚焦面板）；PendingPanel（`PendingPanel.tsx:100-160`）有聚焦+focusin 关闭+scrim，比 outline 完整。**修正**：wheel/touch 落在 scrim 上原生并不会滚被遮挡的 viewport（scrim 不是其祖先，也不是可滚元素）；真正泄漏是 ① 键盘/AT 焦点可经 Tab 进入背后 viewport 并 PageUp/PageDown 滚动它（outline 无 trap）② 流式期间 `autoScrollEnabledRef` 仍驱动 `HappyThreadView:250-264` 程序化贴底 ③ 面板打开时无声明式锁。
- scrollend 依赖：`HappyThread.tsx:1380-1394` 只有 `scrollend`/`focusout` 清 `keyboardResumeActive`（另有 :918-919/:1118 keydown 分支）；`handleScrollEnd` 清前再判一次 coverage。老 Safari/iOS WebView 无 `scrollend` 时，键盘上滚意图可能粘滞。

**改法**
1. 意图边界：`handleWindowPointerDown/MouseDown` 改 `event.target === viewport`（或 `!target.closest('[data-floating-composer],[data-berry-nested-scroll],button,a,input,textarea,[contenteditable]')`）；composer 内 pointercancel 不进入 750ms 宽限；`scrollInputAtRef` 只由 wheel/touchmove/滚动键/scrollbar（target===viewport）刷新。
2. 三处 `viewport.scrollTo` 收敛进 `scrollToBottomInstant({cancelMomentum:false, force?:boolean})` 并前置 `if (hasUserScrollPriority(...)) return`；把 `autoScrollEnabledRef+atBottomRef` 收敛为 `followingRef + source`（纯函数移植 ZCode `v4/timelineScrollAnchor.ts:57-196`：`resolveFollowingAfterScroll`/`reconcileFollowingForContentAnchor`/`anchorActionAfterContentChange`），去掉或降级 2s recency 启发式。
3. 遮罩锁（声明式）：`backgroundScrollLocked = outlineOpen || pendingOpen || shareSelectionOpen` → viewport 加 `overflow:hidden`/`data-berry-scroll-locked`（复用 `index.css:553-556` 机制或新属性），跟随逻辑 locked 时暂停（内容增长只更新几何不 `scrollTo`）；给 outline panel 补 `role="dialog" aria-modal` + focus trap + 打开聚焦、关闭还焦点（与 P1-7/P1-3 共享 primitive）。**测试三件事**：Tab 能否把焦点送进背后 viewport；流式增长时 viewport.scrollTop 变不变；焦点在 viewport 时 PageDown 是否被锁。
4. `scrollend` 兜底：`setTimeout` 300ms 静默或 `pointerup/touchend` 清理（保留 scrollend 优先）。
5. **队列发送强制吸底 → D15（需拍板）**：现状 `SessionChatView.tsx:579` 对所有非 scratchlist accepted 发送 +1 token；`messageDelivery.ts:49-62` `resolveMessageDeliveryMode` 恒 `'queue'`；`HappyThreadEffects.tsx:608-614` → `scrollToBottom()`（无条件 smooth+tail，含 `onJumpToTail`）。ZCode 文档明确 enqueue 不触发、仅显式 send-now 触发。建议默认仅显式立即发送/Steer/立即发送按钮/rewind-fork（`SessionChat.tsx:263`）触发；纯入队不改阅读位置。若选保持现状，文档写明与 ZCode 的有意分歧并去掉“缺陷”表述。

**验收**
- 离底 + 点击发送（queue）→ 按 D15 断言；离底 + 显式 Steer/立即发送 → 到底并恢复 following。
- composer 上 `pointerdown`+`pointercancel`（touch）→ 流式增长仍贴底；点击消息内复制按钮 2s 内不冻结跟随（真实 target 不在 viewport 的点击）。
- 初始 settling 期间手指按下（scrollTop 在底部附近、无向上 intent）→ 不执行 scrollTo。
- outline 打开：Tab 焦点不能进入背后线程；流式增长 viewport.scrollTop 不变；焦点在 viewport 时 PageDown 不滚（锁生效）；关闭后原位。
- 无 `scrollend` 环境 mock：300ms 静默清 intent。

---

### 8.4 最终修正版 P1（同构对齐）

#### P1-1 宽度约束机制：clamp 单源、拖拽零重渲染、CSS 双夹清理、首帧门控
**核验：采纳。** 证据：`useSidebarResize.ts:17-22,43-45,113-120,126-132,151-156`；`index.css:823-840`（`[style*="--sidebar-w"]` 920 起把渲染宽夹到 `100vw−424`；`body:has([data-session-files-panel])` 夹到 `100vw−748` 且无 `:not([data-collapsed])`）；`SidePaneHost.tsx:195-200,262`。**修正**：`-748` 规则按 C1 稳态不咬人（wide 时侧栏 ≤ viewport−908 < viewport−748），只在首帧 null/瞬时不一致生效——主问题是 920–1024 的 `-424` 夹窄 vs ARIA/键盘（存 600 → 渲染 496，`aria-valuenow` 报 600，End/ArrowLeft 成死键），`-748` 是清理项；`SidePaneHost:262` 的 null 猜测按 P0-1(e) 修。**改法**：resolver 输出 columns；`useSidebarResize` 增加动态 max（ZCode `WorkspaceShellLayout.tsx:198-207` `clampWorkspaceSidebarWidth` 已核），ARIA/键盘/持久化用 resolved 值；拖拽中 rAF 只写元素内联 CSS 变量，pointerup 一次 setState+持久化（`aria-valuenow` 可 rAF 直写 DOM 或提交后同步）；删 `SidePaneHost:122-125` 镜像与 `store.ts:631-636` 写盘；删除/收窄 `index.css:823-840`（至少加 `:not([data-collapsed])`），`tailwind.config.ts:14` 从 layout constants 导入；合并 `types.ts:93-95`。**验收**：视口 920/1024/1200/1400 × 存储 600/420/280 断言 `aria-valuenow == getBoundingClientRect().width`、ArrowLeft/End 每步产生可见变化；100 pointermove 写盘 ≤1、SidePaneHost 渲染 ≤2；collapsed 不被 `-748` 夹；拖侧栏跨阈值不翻转。

#### P1-2 Tab strip 收缩与溢出指示
**核验：采纳。** 证据：`SidePaneTabBar.tsx:332`（`min-w-[3.75rem] max-w-[9.75rem] flex-[1_1_9.75rem] shrink-0`）；Tailwind v4.1.18 内存编译：`.flex-\[1_1_9\.75rem\]`(idx 29014) 在 `.shrink-0`(idx 29145) 之前 → `flex-shrink:0` 胜出，156px 固定、60px 死；`:281-284` 无溢出预算/无 mask；`:371-397` `+`/折叠固定在外。ZCode 依据已核：`SidePaneTabTrigger.tsx:152-160`（无 shrink-0）；`sidePaneLayout.ts:4-29 resolveSidePaneTabsOverflow`（60/4/1 容差 + add 按钮宽，避免 RO 反馈环）。**改法**：去掉 `shrink-0`；移植 `resolveSidePaneTabsOverflow` 到 `web/src/workspace/tabOverflow.ts`，`SidePaneTabBar` 用 viewport/content RO+scroll 产出 `isOverflowing/canScrollLeft/Right`，溢出时 `+` 收进/让位、左右 mask 绑 `scrollLeft`；保留 1500ms tooltip 与键盘重排。**验收**：jsdom 设 clientWidth=400，3/4/5 tabs 个宽 60 且 `scrollWidth<=clientWidth`（5 tabs 阈值）；溢出且 `scrollLeft>1` 才有左 mask；390px 下 2 tabs 不滚动不截断关闭按钮。

#### P1-3 统一浮层 primitive（overview / tooltip / context menu / sort menu）
**核验：采纳，修正 1 处。** 证据：`TabOverviewPopover.tsx:95-107`（打开 rAF focus）、`:109-119`（自己的 document pointerdown，rootRef 只包弹层）与 `SidePaneTabBar.tsx:133-143`（另一 document pointerdown，豁免 wrap/button）并存 → 点 trigger 先被弹层判“外部” → `onClose()` → click 又 `setOverviewOpen(open=>!open)` 重开 → **无法用 trigger 关闭**；`:250-258` `absolute left-1 top-full z-40 mt-1 w-72` 且 `role="dialog"` 嵌在 `role="tablist"` 内（`SidePaneTabBar.tsx:262-267`）；`:278` `max-h-[min(60vh,26rem)]`（vh 非 dvh）+ `role=listbox` 无 option；`:234` 关闭按钮 `opacity-0 group-hover:opacity-100`；tooltip `SidePaneTabBar.tsx:243-251,399-407`（fixed 原始坐标、无 max-width、仅 mouseEnter/Leave）；context menu `:409-437`（fixed 原始坐标、仅 onContextMenu）；FilesTab 排序 `FilesTab.tsx:378-409`（absolute，无 outside/Escape）；现成正确实现 `useAnchoredMenu.ts:45-72,80-136`（视口夹紧+top safe-area+outside/Escape+首项 focus）。**修正**：`w-72` 被 `SidePaneHost.tsx:145` `overflow-hidden` 裁只在面板/页宽 <292px 才发生（320 页面 292 刚好不裁），真正问题是 `60vh` 在 iOS 键盘打开后超过可视高 + 自动聚焦弹键盘；按此改描述与改法（`max-h-[min(60dvh,26rem)]` 或基于 `--app-viewport-height`；`(hover:hover) and (pointer:fine)` 才自动 focus）。**改法**：抽 `useAnchoredFloating`（扩 useAnchoredMenu：portal 或 fixed+elevated、夹紧/翻转、safe-area、outside 排除 trigger、Escape、首项/搜索聚焦、关闭还焦点），overview/tooltip/context menu/FilesTab sort/FileTab more/FileActionMenu 分批迁；overview 删自有 outside handler，toggle 由 trigger 单 owner；行 role=option + aria-activedescendant，dialog 加 focus trap/aria-modal；右键菜单接 long-press；sort 菜单走 useAnchoredMenu。**验收**：overview 打开→再点 trigger 关闭；320px 不越界；Esc/外点关+焦点回 trigger；touch mock 下不自动聚焦、tap 后 2s 不出 tooltip；最左/最右 tooltip 距边≥8px 不压顶安全区；长按开 context menu 不出屏；FilesTab sort 外点/Esc/切 tab 自动关。

#### P1-4 子表面按容器宽度响应（composer fit / TerminalTab / SessionHeader）
**核验：采纳。** 证据：`TerminalTab.tsx:70-85`（`COMPACT_TERMINAL_QUERY = '(max-width:640px), (pointer:coarse)'` OR；legacy `routes/sessions/terminal.tsx:116` 同款，随 P1-10 删除）；底栏 `:525-658` `shrink-0` 无 max-h（390×844 下 toAgent+模式+编辑器+网格+页签 ≈300–380px，加 48px tab 条与键盘后终端视口趋 0）；composer `HappyComposerView.tsx:333` useNarrowViewport 控 model/effort，`:1143` 工具栏单行 `flex min-w-0 items-center gap-1` 无实测收起；`SessionHeader.tsx:496-497` 无固定高、`:555-598` 桌面元数据 `hidden flex-wrap ... sm:flex`、`SessionHeaderWorkStatus.tsx:59` 也是 `flex-wrap` → header 可长高；ZCode 依据已核：`useComposerToolbarFit.ts:3-60`（`toolbarOverflow(root)` 实测 + priority 逐档）。**改法**：TerminalTab 拆 `compactDeck = width<480（组件自身容器实测/@container） || (coarse 仅按键台)` 与 `mobileInput = width<640 && (hover:none||coarse)`；底栏 `max-h-[min(45dvh,20rem)] overflow-y-auto` 或快捷键默认收起/分页；composer 新增 `useComposerToolbarFit`（移植 ZCode priority 档位：extension→0..3→provider→thought→model→iconOnly），`useNarrowViewport` 不再管 composer；SessionHeader 内层行固定 `h-12 shrink-0 overflow-hidden`（外层保留 pt safe-area），元数据单行/按容器截断，标题 `@container` 档；`files.tsx` 复用点随删。**验收**：1440 视口 + composer 容器 420 工具栏按档收起且 `scrollWidth<=clientWidth`；TerminalTab 容器 360（桌面）compact、容器 700+coarse 只按键台紧凑，底栏有上限可内滚，390×844+键盘 400 时终端视口>0；Header 注入多条元数据高度恒定；tabs.test 增 TerminalTab 视图测试。

#### P1-5 Tab 可见性门控与激活刷新
**核验：采纳。** 证据：`SidePaneHost.tsx:143-170` 全量渲染 hidden，`:162` 只给 files/changes/file/terminal 传 active（`NewTabPage` 不传，:41）；`FilesTab.tsx:175`、`ChangesTab.tsx:129`、`FileTab.tsx:199` 均不取 active；`FileTab.tsx:229-245` 查询 `enabled` 与 active 无关、`:267-270` `useShikiHighlighter(decodedContent)` 无条件、`:469-501` `displayMode==='file'` 渲染 `HtmlFilePreview`（`HtmlFilePreview.tsx:7,34-60` sandbox iframe + inline assets，`:494` Markdown）；`FilesTab.tsx:193-196`、`ChangesTab.tsx:136` 常驻请求；`query-client.ts:3-14` staleTime 5s、不随焦点刷新；`FileTab` 无激活刷新；`store.ts:448-528` 单例命中只激活；`FileTab.tsx:36-38` scroll key 无 mode。ZCode 依据已核：`animatedSidePanePanelModel.ts:68-110` heavy content 门控；`AnimatedSidePanePanel.tsx:1380-1400` 注释。**改法**：`TabBody` 全传 active；`FileTab` active=false 裁剪 body（卸载 iframe/Shiki/Markdown，保留 header/滚动/查询缓存），active 变 true 或 `refreshNonce` 变 → invalidate `gitFileDiff`/`sessionFile`；`FilesTab/ChangesTab` 查询 `enabled`/refresh 与 active 关联（停订阅不丢缓存）；`store.openRequest` 命中已有 FileTab 递增 `refreshNonce`；scroll key 加 mode。**验收**：隐藏 FileTab 不发起请求（api spy）；隐藏 HTML 预览 iframe 不执行（卸载断言/rAF 计数）；切回触发一次 refetch 且滚动/displayMode 保留；再次点击被单例命中的文件会刷新；刷新恢复 3 个 tab 只有 active 发请求。

#### P1-6 Tab 状态入模型 + 滚动保存时机 + 最近关闭规范化
**核验：采纳。** 证据：`NewTabPage.tsx:65-66`（local query/activeIndex）；`FilesTab.tsx:181-185`（local query 不回写/showDirectories/changedOnly）；`ChangesTab.tsx:130,166`（source 不回写）；`FileTab.tsx:225-227`（displayMode 不写回 tab.mode）；全局偏好混用（`FilesTab.tsx:30`、`useCodeWrap`、`lib/file-markdown-preview.ts`）；滚动保存 `FilesTab.tsx:238-255`（`[sessionId]` cleanup，刷新不跑）、`FileTab.tsx:299-314`（cleanup 读可变 ref、恢复只随 `fileScrollKey`/loading）、`ChangesTab.tsx:198`/`NewTabPage.tsx:216` 无；`DirectoryTree.tsx:331-353` 是正确“变化即写”；`store.ts:597-618` reopen 不去重、`:240` 只 file 去重。**改法**：types 扩展 `WorkspaceNewTab.query?`、`WorkspaceFilesTab.viewState?{showDirectories,changedOnly}`、`WorkspaceFileTab.displayMode?`、`WorkspaceChangesTab.source`；store 增 `patchTab`；用户操作走它（受控/状态提升）；`routeSync` 明确哪些字段进 URL（`query`/`source` 在解析 schema 也要能读，否则别写 URL）；共享 `useTabScrollRestore(key, active, ref)`（active 变 true 恢复、false 写、滚动节流写、pagehide 写；cleanup 用闭包元素）；补 Changes/NewTab 键与 File mode；全局偏好与 Tab 状态命名分离；`reopenClosed` 先 `findSingletonTab`；`parsePersistedWorkspace` files/changes 去重。**验收**：重挂/刷新后 Files(query/showDirectories/changedOnly)、File(displayMode)、Changes(source)、NewTab(query) 保留且 URL 一致；往返切 tab 滚动保持（含 display:none 复位后恢复）；关闭 Files→重开→overview 重开旧记录仅 1 个；legacy 滚动测试迁到真实 Tabs。

#### P1-7 Tab ARIA 关联、焦点生命周期与触摸可达性
**核验：采纳。** 证据：`SidePaneTabBar.tsx:289-303` 有 role/aria-selected/roving tabIndex 但无 id/aria-controls；`SidePaneHost.tsx:151-156` tab body 无 role=tabpanel/aria-labelledby；激活不聚焦：`TerminalTab.tsx:271-281`（active 变只 attach+dispatch resize，无 focus；focus 仅在 mount 的 `:313`）、`NewTabPage.tsx:128-135`（仅 mount）；关闭不迁移焦点：`SidePaneTabBar.tsx:351-365,416-435`；overview 无 focus trap/返回值（`TabOverviewPopover.tsx:164-182,250-258`）；触摸：overview 关闭 `:234` opacity-0、tab 关闭 `:355-357` h-5 w-5、行 min-h-8、tab 条按钮 h-8 w-8、iOS 长按无 contextmenu、`title` 承载关键信息；14px 输入：`NewTabPage.tsx:233,271`、`FilesTab.tsx:351`、`ChangesTab.tsx:169`、`TabOverviewPopover.tsx:271`、`TerminalTab.tsx:570`（对比 `index.css:12 --text-mobile-input-safe:1rem`）；命令框 `TerminalTab.tsx:564,570` rows=1 h-10 resize-none。ZCode 依据：Radix Tabs/`mobileTextInput.ts`（已核：767+coarse 只输入）、`NewTabLauncher.tsx:79 compact-web:opacity-100`。**改法**：tab id+aria-controls、body role=tabpanel+aria-labelledby；关闭后 focus 邻 tab；TerminalTab active→rAF focus xterm/命令框、NewTabPage 接收 active 首次/变 active focus 搜索框；overview 走 P1-3 primitive（aria-modal/trap/还焦点）、行 role=option；触摸：`(hover:none)` 下 overview 行关闭常显、命中区 ≥40–44（视觉可小）、工具栏图标 `after:-inset-1`、长按菜单；紧凑档输入用 16px token（与 P0-1 inputMode/compact 同源）；Terminal 命令框 auto-grow（rows=1，min(3~4 行,33%) 封顶内滚）。**验收**：tab↔tabpanel 对应；关 tab 后 activeElement=邻 tab；激活 Terminal 焦点在 xterm/命令框；overview Esc 还焦点+aria-modal；hover:none 下关闭按钮可点；紧凑档输入 16px 断言；命令框增高并封顶。

#### P1-8 设置页覆盖 workspace 而非卸载（全局覆盖层保活）
**核验：采纳（D12 条件）。** 证据：`router.tsx:953-957` settingsRoute 挂 rootRoute（与 sessionsRoute 平级，routeTree `:1059-1088`）；`App.tsx:864-901` `<Outlet/>` 在 StatusStack 内 → 进 /settings 即卸载 SessionWorkspaceLayout/SessionChatView/HappyThread；`settings/layout.tsx:50` 自己有 app-scroll-y。ZCode 依据已核：`RootWorkspaceContent.tsx:114-135`（opacity-0+pointer-events-none+aria-hidden+inert，注释明确不能用 hidden/invisible）。**改法**：保留 `/settings/*` URL，但 settings 覆盖在常驻会话壳上：仅当“从会话进入”（记录 origin session id）时保活该会话壳（从列表/browse/share 进入不保活）；`<div aria-hidden inert className="pointer-events-none opacity-0">` 保活 workspace（禁止 hidden/visibility:hidden），焦点还给进入前元素；直达 /settings 正常渲染不依赖会话壳。**依赖**：路由树重构或 App 层叠加；与 P0-7 滚动记忆、P0-3 焦点共享。**验收**：`/sessions/x`→`/settings`→返回：滚动/展开工具卡/composer inset/焦点/active tab 全保留；被盖会话 inert 不响应键盘；设置 Esc/back 焦点回原按钮；直达 /settings 无会话也正常。

#### P1-9 nested-scroll 契约与内层滚动条可发现性
**核验：采纳但缩小范围。** 证据核实：
- **成立**：`index.css:501-546`（`.chat-scroll-y` 及 `.chat-scroll-y *` 隐藏滚动条，仅 `.berry-inner-scroll` 放行）；`WorkflowNoticeCard.tsx:210` `<pre class="max-h-40 overflow-auto">` 在 thread 内（`SystemMessage.tsx:166`、`ToolMessage.tsx:406`、`trace.tsx:289`）→ 滚动条被隐藏且无 `data-berry-nested-scroll`（`HappyThreadHelpers.tsx:128-136` 只认该属性）；**横向**内滚盒（`CodeBlock.tsx:178`、`markdown-text.tsx:458,934`、`shiki-highlighter.tsx:70`、`mermaid-diagram.tsx:227,232,428`、`CodexPatchView.tsx:10`）滚动条同样被 `.chat-scroll-y *` 隐藏（综合路线 未列全）；`context.tsx:64,91,124,130` 的 `onNestedScrollFollowChange` 由 `HappyThreadView.tsx:741` 提供但全仓无消费者（只测试 stub）；`HappyThread.tsx:343-366` `updateScrollbarGutter`（`scrollbar-width:none` 下 offsetWidth−clientWidth=0 + coarse 媒体用 overlay）与 `index.css:670-694` `--chat-scroll-gutter-inline` 为空转链。
- **剔除**：`DiffView.tsx:170` 在 Radix `DialogContent`（`ui/dialog.tsx:20-30` Portal 到 body）内 → **不在 `.chat-scroll-y` 内**，全局 thin scrollbar（`index.css:378-395`）正常，也不需要 `data-berry-nested-scroll` 手势标记；`ToolCard.tsx:437` 非 inline 分支不可达（3 个调用点 `ToolCard.tsx:681-687`、`ToolGroupCard.tsx:167-174,454-461` 全传 `inline scrollable` → 永远走 inline 分支）。
- **改法**：抽 `ThreadInnerScroll` 组件（`data-berry-nested-scroll="true"` + `berry-inner-scroll` 成对强制）；替换 `WorkflowNoticeCard.tsx:210`；对全仓 thread 内 `overflow-auto|overflow-y-auto|overflow-x-auto` 做清单并逐个标注；滚动条策略（D5）从“只放行纵向 berry-inner-scroll”扩到“横向内容盒有 affordance（thin 滚动条或 mask/边缘阴影）”；删 `onNestedScrollFollowChange`/`handleNestedScrollFollowChange` 或真正接线并测；清理 `updateScrollbarGutter`/`--chat-scroll-gutter-inline` 死链（除非 D5 恢复主滚动条，不做）；内层工具/思考详情补“离底停跟随、距底跟”的语义（`ToolMessage` 已有部分，补齐）。**验收**：静态清单（thread 内滚动盒全带标记或有豁免注释）；手势：内盒下滑到顶不误判外层上滚；桌面长代码/表格/HTML/Workflow 结果出现可见横向/纵向 affordance；主滚动条仍隐藏；`onNestedScrollFollowChange` 无死导出。

#### P1-10 清理双实现/死路由与测试迁移（单一渲染 owner）
**核验：采纳。** 证据：`router.tsx:64-66` lazy import Files/File/TerminalPage；`:836-910` 三条子路由绑定 `component: lazyRoute(...)`；`SessionDetailRoute`（`:621-634`）无 `<Outlet/>` → 三页永不挂载（总 2327 行：files 779/file 606/terminal 942）；`SessionFilesPanelProvider`/`useSessionFilesPanel`（`SessionFilesPanel.tsx:91-105`）无 Provider 挂载，仅 `routes/sessions/files.tsx:356` 消费；过时命名：`SidePaneHost.tsx:107`、`:215` `data-workspace-pane="overlay"`、`:214` `data-testid="workspace-narrow-overlay"`、`workspace.ui.test.tsx:380-401`；测试基线：`test/setup.ts:59-75` matchMedia 恒 false；**补**：`workspace.ui.test.tsx:15-27,53-63` 把 `@tanstack/react-router`、`useTerminalSocket`、`TerminalView` 全 mock（布局/路由/终端生命周期测试“看起来有”但测不到真实行为）；`tabs.test.tsx:85-222` 只覆盖渲染/filter/diff-first/more。**改法**：`router.tsx:836-910` 去掉 component（保留 path+validateSearch 校验 URL）并删 lazy import；先迁移有价值用例到真实组件测试（滚动恢复、搜索防抖、错误态、排序、终端 compact 矩阵、`isPureBrowseFileSearch`/`isBinaryContent`/`getSessionFilesBackSearch` 迁出），再删 routes 与旧测试；删/接 `SessionFilesPanelProvider`；`data-workspace-pane="page"`、`data-testid="workspace-page"` 同步改测试/e2e；`test/setup.ts` 提供可控 matchMedia mock；补真实 router/history 与 Terminal harness。**验收**：路由表测试只由 `SidePaneHost` 渲染一次；删除后 tsc/vitest 全绿；迁移后的用例覆盖原 legacy 覆盖点；e2e 布局项目存在。

#### P1-11 composer 停靠带边界与安全区
**核验：采纳，修正 `hidden` 子项。** 证据：`FloatingComposerLayer.tsx:14-39` 量整个 `layerRef` 高度 → `--berry-composer-inset`（`:31-33` 监听 RO+window resize）；层内容不只 composer：`SessionChatView.tsx:963-1021`（codex 错卡通知、`ScratchlistMigrationBanner`、`AsyncQuestionsPanel`、`ScratchlistDrawerHost`、`HappyComposer`）→ 任一出现都改 `scrollHeight`（`HappyThreadView.tsx:860` 当 paddingBottom）；`index.css:1577-1579` `.composer-float-layer:has([data-expanded]) { top: 0 }` → 展开时 layer 高 = 整屏 → inset = 整屏 → 线程多一整屏底留白；底安全区：`HappyComposer.tsx:600`（iOS PWA `pb-0`）+ `HappyComposerView.tsx:808-809` 无 `env(safe-area-inset-bottom)`；`FloatingComposerLayer.tsx:45` hidden 只有 `max-sm:hidden`（≤640）。**修正 `hidden` 子项**：641–919 的 outline/pending 面板是 `sm:w-[24rem]`（`ThreadSidePanel.tsx:14`），不是整页面板；且 overlayOpen（page 打开）时 chat 列整体 `hidden`，不存在“与整页面板重叠”；仅在 641–919 且 chat 可见时 composer 留在 24rem sheet 之外（z-20 同在 scrim 上），属桌面可用性小项——不作为主要理由，改随 new primitive 统管。**改法**：新增 `dockRef`/`data-composer-dock` 只包 composer 本体测高（或把 AsyncQuestions/Scratchlist/banner 移出被测量节点）；`data-expanded` 时不发布整屏 inset（保持停靠高度或 0）；layer `padding-bottom: env(safe-area-inset-bottom)`（并因此被量入 inset）；层 `hidden` 改由 overlay/模式状态决定（与 P0-8 的锁共用）；缺省拓扑按 D6-A：inset 预留与滚动视口可视底边一致（inset 写入滚动容器 margin/padding-bottom 或保留内容 padding 但保证 scrollToBottom 可视区=composer 上沿），并加底部遮罩/渐变保证滚动内容不“穿”到 composer 下。**验收**：展开编辑器 `--berry-composer-inset` ≤ dock 高度、收起不回弹；AsyncQuestions 出现/消失只改 dock 高度、线程 `scrollHeight` 不抖；composer 上滚轮不滚会话、关闭层后视口可视底边在 composer 上方；`--berry-composer-inset` 含 env；新 Tab 最后一行不被 home indicator 挡。

#### P1-12 根壳永不滚动：document 退出滚动链，路由/面板各自持有滚动容器
**核验：采纳但缩窄范围。** 证据：`index.css:403-425`（html/body 有高度链，但非 Telegram `overflow-y:auto`）、`:433-437`（#root 只 height:100%）、`:439-445`（`html:has(.chat-scroll-y)` 特例）；`useViewportHeight.ts:35-43`（iOS PWA 键盘 `window.scrollTo(0,0)` 兜底）；`router.tsx:1102` `scrollRestoration:true` 也在管 document。**修正“依赖 document 滚动”的清单**（已回读）：`router.tsx:712` NewSessionPage 有 `app-scroll-y flex-1 min-h-0`；`WorkspaceBrowser.tsx:441` 有 `app-scroll-y`；`routes/share/index.tsx:302` 有 `app-scroll-y`；`settings/layout.tsx:50` 有 `app-scroll-y`；`SessionListView.tsx:890` 有 `app-scroll-y`；聊天 `HappyThreadView.tsx:857`。真正无内层滚动容器的只有：`LoginPrompt.tsx:213`（`h-full flex items-center justify-center`，内容少）、`SessionsIndexPage`（`router.tsx:520-545` 居中）、`SessionDetailRoute` 的 loading/notFound 占位（`router.tsx:606-619`）、路由错误兜底；只有内容超过视口才会把 document 顶成滚动容器。**改法**：`html/body/#root` 固定 `height: var(--app-viewport-height,100dvh); overflow:hidden`，删 `:has` 特例；给上述少数路由套 `h-full min-h-0 app-scroll-y`（或保证内容自适高度）；`scrollRestoration` 范围与 P0-7 一起收口；保留动态视口链与 `scrollTo(0,0)` 防御。**验收**：各路由注入超长内容后 `documentElement.scrollHeight <= innerHeight` 且 `body.scrollHeight <= innerHeight`；`rg "html:has" web/src/index.css` 为空；login/error/index 键盘滚动正常；iOS PWA 键盘开合无整页位移。

#### P1-13（新增）Bot ledger 第三侧表面纳入统一布局模式/宽度预算
**裁决：新增重大遗漏，P1（bot-home 会话可达 P0 级挤压）。**
**证据（已回读）**
- `SessionChatView.tsx:663-666`：`homeBot && ledgerOpen ? ' sm:pr-[452px]' : ''` —— 在 chat 列**内部**加 452px 右内边距（注释自述 “440px + gap”）。
- `components/Bots/BotLedgerSheet.tsx:209-213`：`fixed inset-0 z-50 ... sm:inset-auto sm:right-0 sm:top-0 sm:h-[100dvh] sm:w-[440px]`（Radix Dialog portal）。
- `components/Bots/useLedgerDesktop.ts:9-13`：`LEDGER_DESKTOP_QUERY = '(min-width: 640px)'`（第二套宽度判据，与 split 920/停靠 1200 无关）。
- 组合后果（可算）：1400 视口、侧栏 420、docked 工作台（容器 976、pane 480、chat 492）时打开账本 → chat 内容宽 = 492−452 = **40px**（Header/composer/thread 全压扁），且 440px fixed 账本（z-50）**盖在 docked 工作台栏上**；1000 视口（sidebar 420、page-in-main）账本打开时 chat 宽 1000−424=576−452=124px；<640 才是全屏 modal。
- page 模式下账本仍开着（`ledgerOpen` 由 `SessionChat` 持有，与 `SidePaneHost.collapsed` 无关）→ 固定右侧 440 盖住整页工作台；`sm:pr-[452px]` 加在被 `hidden` 的 chat 上无效果。
- 与工作台 pane 无任何互斥/联动编码（`SessionChatView.tsx:211,681-682,713-718` 仅自己开关）。

**改法**
1. 把账本作为**第三侧表面**接入 `resolveLayoutMode` 的 columns：账本 docked 条件 = `mode!=='single' && 剩余宽度（viewport − sidebar − workspace pane − handles）− LEDGER_WIDTH(440) − GAP ≥ CHAT_MIN(420)`，且 **workspace pane 已 docked 时不与之并排**（二选一：账本作为工作台的一个 Tab/同栏叠加；打开账本时先收起工作台 pane；或账本改为覆盖工作台栏的 overlay 而不是挤 chat）。
2. 移除硬编码 `sm:pr-[452px]`：由布局层产出 `--ledger-dock-width`（或 flex 三栏成员）并统一测量；`useLedgerDesktop` 判据改为 resolver 的 `ledgerMode:'overlay'|'sheet'|'modal'`（在 <920/single 或宽度不足时为 modal/sheet）。
3. page 模式（`overlayOpen`）下账本不得盖工作台页：自动关闭/收起账本，或账本成为 page 内 overlay 且 z 在 page 顶栏之下。
4. ZCode 对照：ZCode 没有账本这类固定宽侧表面；其原则是“侧表面尺寸/显隐由壳层布局一次算（`WorkspaceShellLayout` clamp + auto-collapse）”——ZCode 原则推断。

**验收**
- 1400 视口 + 侧栏 420 + docked 工作台 + 账本：chat 内容宽 ≥420（或模式按规则改 overlay/互斥），账本不覆盖工作台栏（几何断言：无交叠 rect）。
- 1000 视口：账本按规则为 sheet/overlay/modal，chat 不被压到 <420。
- 640–919：与 split 行为一致（不再用 640 单点决定 440 侧栏）。
- page 模式打开账本：账本不覆盖工作台页（或自动收起）。
- `useLedgerDesktop` 不再有独立 `matchMedia('(min-width: 640px)')`（并入 layout 白名单）。

#### P1-14（新增）页面接管/工作台面板的焦点所有权与还原
**裁决：新增遗漏，P1（a11y/键盘生命周期）。**
**证据（已回读）**
- `SidePaneHost.tsx:276-282`：`overlayOpen` 时 chat 列 `hidden` + `inert`；若焦点原在 chat 内（composer、消息按钮、SessionHeader 的 workspace toggle `SessionHeader.tsx:604-616`），元素被隐藏/inert → 焦点丢到 body。
- 全仓 `web/src/workspace/**` 的 focus 调用只有：`SidePaneTabBar.tsx:152,167,174`（tab 键盘导航）、`NewTabPage.tsx:128-135`（mount 聚焦搜索框）、`TabOverviewPopover.tsx:95-107`（打开聚焦）、`TerminalTab.tsx:313,372,404-446`；**无**“进入 page 时把焦点移到 page 顶栏/面板、退出时还原到触发元素”。
- 关闭 page（`PanelCollapseIcon`，`SidePaneTabBar.tsx:384-396`）后焦点落 body（按钮随 page 卸载）；且 `SessionHeader.tsx:224-242` 的“窄屏进入会话聚焦标题”只在 ≤640 生效（641–919 单栏时也失效，与 P0-1 同源）。
- ZCode 对照：`RootWorkspaceContent.tsx:114-135`（覆盖层 inert 保活 + “等用户显式返回后再恢复交互”契约）；`WebRemoteControlMobileShell.tsx:172-196` 移动壳有常驻顶栏；ZCode 对 focus restore 是原则推断。

**改法**：加 `useSurfaceFocusOwnership`（或在 `SessionWorkspaceLayout` 内统一）：进入 page（`overlayOpen` false→true）时记录 `document.activeElement`（若在 chat 内），把焦点移到 page 顶部返回按钮/顶栏（page open 后 rAF）；退出（true→false）时聚焦回记录元素（若仍在 DOM）否则回 SessionHeader 的 workspace toggle；从 page 内点开 Tab（激活 Terminal/NewTab 的聚焦见 P1-7）沿用其规则；关闭 tab 焦点落邻 tab。与 P0-3 返回按钮、P1-7 共用焦点 primitive。

**验收**：`/sessions/s1` 焦点在 composer → 点 header toggle 打开工作台 → `document.activeElement` 在 page 顶栏（return 按钮）；点返回 → 焦点回到原 composer/触发按钮；`inert` 下 Tab 不会落到背后 chat；641–919 单栏进入会话聚焦标题（`SessionHeader` a11y 修正）；page 关闭后 activeElement 非 body。

---

### 8.5 最终修正版 P2（体验打磨，不阻塞）

- **P2-1 统一 PaneState 状态槽**：维持。证据：五 tab 裸文本状态（`FilesTab.tsx:426-466`、`ChangesTab.tsx:199-227`、`FileTab.tsx:447-531`、`NewTabPage.tsx:243-251`、`DirectoryTree.tsx:82-92,299-308`），仅 `TerminalTab.tsx:477-493` 带 Retry。抽 `components/PaneState`，补出口动作（retry/清搜索/显示目录/切回 all），统一骨架；验收同 综合路线。
- **P2-2 长内容横向溢出**：维持并扩：`FileTab.tsx:359-370` 面包屑（各段 truncate、无横滑）；`markdown-text.tsx:934` 表格 `overflow-x-auto` 且滚动条被 `.chat-scroll-y *` 隐藏；**同样适用于 `CodeBlock.tsx:178`、`shiki-highlighter.tsx:70`、`mermaid-diagram.tsx:427`**（与 P1-9/D5 合并处理）。面包屑改 `overflow-x-auto`+`min-w-max`+贴右+mask；表格加 sticky 横向滚动条/边缘阴影（可选放大 Dialog）。
- **P2-3 DirectoryTree**：维持。原报告 `DirectoryTree.tsx:210-211` 缩进无上限（未在本轮单独回读该行）；`FilesTab.tsx:423` `overflow-x-hidden`；sticky 路径条、缩进封顶 `min(depth,6)*12` 或允许横滑。
- **P2-4 展开态跨重挂 + 强制展开语义**：维持。`ToolMessage.tsx:479` 本地 `useState(false)`；`SessionChatView.tsx:894` `key=thread-${id}` 重挂；详情懒挂已做。建 renderer-local `Map<toolKey, boolean>`（有上限）+ 运行中/中断强制展开；与 chatScrollMemory 配合。
- **P2-5 触摸命中区与 hover-only 残余**：维持，与 P1-7 合并统计；`FilesTab.tsx:321,336,374,417` 等 28/32px；BotsSection 已有正确范例。
- **P2-6 能力缺口：Browser entry 由 capability 驱动**：维持（`NewTabPage.tsx:91-98,157-159,197-203` 恒渲染 Browser 卡 + toast；ZCode `NewTabSearch` 传 `supportsBrowser`——原则同向）；`supportsEmbeddedBrowser` 恒 false 预留。
- **P2-7 桌面完整视图 full-view**：维持“不做/可选”，**理由加强**：ZCode 文档明确该功能仅桌面 Electron，普通 Web/手机不提供入口（已回读 `side-pane-full-view.md` 状态行）；不进本轮路线，若将来做需 D8。
- **P2-8 “关闭当前上下文”统一解析顺序**：维持（`Z: lib/closeActiveContext.ts` 未逐行复核；Berry 侧 `SidePaneTabBar.tsx:121-125`、`TabOverviewPopover.tsx:174-200` 各管各的 Escape；新增协调器）。顺带纳入 P1-3 的 overlay primitive（Escape 顺序由 primitive 统一）。

---

### 8.6 被剔除 / 降级 / 改写的事项（不再按原表述进入路线）

| # | 原表述（来源） | 核验事实 | 处置 |
|---|---|---|---|
| R1 | P0-1 “`/sessions` 索引 main 写死 `hidden split:flex`，desktop-site 手机在 ≥920 时 nav 与空 index main 同时显示”（layout-mode-shell G2） | nav `w-full shrink-0`（`router.tsx:419`）+ main `flex-1 min-w-0`（:497）→ main 实宽 0，无可见缺陷 | 从缺陷证据移除；降为“顺手的条件渲染清理” |
| R2 | P0-2 “`terminal.open` 增加 terminalId，hub 按 id 匹配”（tab-lifecycle G9） | hub 文档 `terminal.rs:43-49` 明确 page 永不指定 terminal；前端 `tab.terminalId` 从未上送 | 改为 `reattachKey`（opaque key）方案 |
| R3 | P0-8 “遮罩：wheel/touch/拖 scrollbar 均不改 scrollTop”（zcode-scroll-viewport G3 的测试写法） | scrim 是 viewport 的兄弟按钮（非祖先），wheel/touch 落 scrim 原生就滚不到 viewport；真正漏洞是焦点逃逸 + 程序化 follow | 改写锁的实现与验收（焦点、程序化、lock 属性） |
| R4 | P0-8 “任何发送成功都强制吸底 = 缺陷”（zcode-scroll-viewport G4） | 代码属实（`SessionChatView.tsx:579` + `messageDelivery.ts:49-62` 恒 queue + `HappyThreadEffects.tsx:608-614`）；但 composer 发送本身是显式用户动作，ZCode 的分界是 enqueue vs send-now | 从 P0 缺陷降为 **D15 行为决策** |
| R5 | P1-9 “`ToolCard.tsx:437` 非 inline 分支无标记”（pane-internals/scroll-composer） | 3 个 `ToolDetailDialogContent` 调用点（`ToolCard.tsx:681`、`ToolGroupCard.tsx:168,455`）全部传 `inline scrollable` → 非 inline 分支不可达 | 从“活缺口”移除；可当死代码清理 |
| R6 | P1-9 “`DiffView.tsx:170` 可纵滚消息内盒无标记” | 在 Radix Dialog Portal（`ui/dialog.tsx:20-30`）内、`.chat-scroll-y` 外，全局 thin scrollbar 正常，无需 nested 标记 | 从清单剔除 |
| R7 | P1-12 “login / new session / browse / share 未包内层滚动容器”（zcode-scroll-viewport G8） | NewSession `router.tsx:712`、WorkspaceBrowser `:441`、Share `routes/share/index.tsx:302`、Settings `layout.tsx:50`、SessionList `SessionListView.tsx:890` 都有 `app-scroll-y` | 缩窄到 LoginPrompt/索引/错误/空态；工作量大幅缩小 |
| R8 | P0-5 “全仓无 popstate 处理（rg 只命中 App.tsx:400）” + “需监听 popstate” | 实际 0 命中；TanStack 自己处理 popstate 更新 location，`SidePaneHost` effect 1 已响应 chat intent | 删“自建 popstate 监听”；只补 push/state 标记/延迟折叠/Telegram back |
| R9 | P0-1 迁移清单含 `ShareTurnDialog.tsx:729-733`、`useTheme.ts:82`（layout-mode-shell G5 阈值分裂） | 前者是分享图导出宽度几何，后者是 iOS theme-color UA；均非页面布局 | 移出布局模式迁移清单 |
| R10 | P1-3 “`<300px` 面板会被 `overflow-hidden` 裁” | popover 宽 288+left 4=292；320 页面刚好不裁；真问题是 `60vh`（非 dvh）在键盘弹出后超可视高 + 自动 focus | 修正描述与改法 |
| R11 | P1-11 “hidden `max-sm` 使 640–904 的 mobile UA 打开 outline/pending 与整页面板重叠” | 641–919 面板是 `sm:w-[24rem]` 侧 sheet（`ThreadSidePanel.tsx:14`），且 page 打开时 chat 整列 `hidden` | 降为小项，随 P1-3/P0-8 primitive 处理 |
| R12 | P0-1 DoD `rg matchMedia\|maxTouchPoints\|... 只剩 layout/*` | 合法需保留：prefers-color-scheme / prefers-reduced-motion / display-mode / 输入模态 coarse | 收窄 DoD（P0-1(f)） |
| R13 | P0-1 首帧 “先渲染一帧展开（200ms 过渡）” | 是 `useEffect` 后折叠（约一帧可见）且 `containerWidth===null` 时先 docked 渲染再 useLayoutEffect 改 page（子树真 mount/unmount） | 归并到 P0-1(e)/P0-5(b) 的 gate 修复与 render-spy 验收 |
| R14 | P0-2 “hub 对断线保留 PTY 10 分钟”（刷新语义相反） | 核真（`terminal.rs:35-49`）；但补：unmount 不断 socket 时 hub **不会**回收（只在连接断开后 10 分钟） | 新增 owner 生命周期要求（P0-2(b)） |

---

### 8.7 落地顺序（布局专项 W0–W5）

| 波次 | 内容 | 依赖/说明 |
|---|---|---|
| **W0 测基座** | `test/setup.ts` 可控 matchMedia；`layoutMode.test.ts` 骨架；e2e 视口项目骨架；`router.tsx:836-910` 子路由 component 解绑（P1-10 第一步）；workspace 测试 harness 去 mock 化起步（真实 router/history、非假 TerminalView 的 mount spy） | 不改行为；防 W1 后假绿 |
| **W1a 路由契约（独立可先落）** | P0-4 全量（routeSync 纯度/互逆/origin/merge/search 合并/SessionPage 5 处导航/supersede 保留子路由）+ 属性测试 | 纯逻辑 + 单测；不依赖 LayoutMode；与 `router.tsx` 热点先对齐 |
| **W1b 首帧与 new-tab / 持久化边界** | P0-5(b)（首帧 gate、new-tab 路由 key、sessionStorage 拆偏）+ P0-6 可先落部分（持久化字段、dispose 接线） | 依赖 W1a 的 routeSync 形状；`/new-tab` 子路由需路由表/`getScrollRestorationKey`/`useAppGoBack` 同步 |
| **W1c 历史与返回** | P0-5(a)（mode 感知 push/state 标记、`leaveWorkspacePage`、Telegram back）+ P0-3（page 顶栏 safe-area/返回/标题、底安全区、docked 顶边、SidebarShowButton）+ P1-14（焦点所有权） | 依赖 P0-1 的 mode；P0-3 顶栏与 P1-14 同批 |
| **W1d LayoutMode 根因** | P0-1（layout/* + 迁移 router/SidePaneHost/SessionFilesPanel/Header/composer/TerminalTab/settings/useLedgerDesktop/input-mode 探针）+ P1-1（宽度机制）+ P1-13（ledger 入模型） | 最大块；W1b/W1c 需要的 mode 先以纯函数落地再迁 call site；D9/D10/D11/D16/D17 先拍板 |
| **W2 宿主与资源** | P0-2（WorkspacePaneFrame、registry 资源上移+owner 生命周期、reattachKey 协议、store→registry 桥、单例规范化、清理接线）+ P0-6 余下（collapsed 分端、auto-collapse 移壳、width 单 owner） | 依赖 W1d 的 mode 与首帧 gate；hub 协议前后端同批；并行脏文件注意 |
| **W3 滚动** | P0-7（chatScrollMemory、隐藏帧守卫、键盘重贴底、inset 隐藏归零、单 owner）+ P0-8（pointer 边界、scrollTo 收敛、遮罩锁+outline focus trap、scrollend）+ P1-6（Tab 状态入模型/滚动时机）+ P1-11（composer dock 测量/底安全区）+ P1-12（根固定） | 依赖 W2 的 page/状态模型；P0-7 与 P0-8 的锁共用；P0-7(6) 与 W1a push 一起验证 |
| **W4 同构 P1** | P1-2、P1-3、P1-4、P1-5、P1-7、P1-8（D12=A 时）、P1-9、P1-10 余下 | 可按模块并行；P1-10 删除尽量早做降回归成本；P1-2/3/7 共享 primitive |
| **W5 P2 + 决策** | P2-1..P2-8；D1–D17 拍板结果落文档 | P2 不阻塞；full-view/Browser/Review 另立项 |

**范围控制**：原 W1 把 P0-1+P0-4+P0-5 捆一起过大；拆为 W1a→W1b→W1c→W1d；W1a 可独立发版，不等 LayoutMode 先修 `origin`、search 吞键、SessionPage 自残折叠、supersede 丢子路由。

---

### 8.8 测试矩阵（修正版，重点“能抓回归”）

| 层 | 测试文件 | 覆盖（★=新增/修正） |
|---|---|---|
| 布局模式 | `web/src/layout/layoutMode.test.ts`（新） | 表驱动矩阵；★Windows 触屏笔电 1440→docked、iPad Pro 1366（Macintosh+touch）→single、iPhone 980 桌面站点→single；★拖侧栏 420→600→420 mode 不翻转；★首帧容器 800 不出 docked（render spy） |
| 根壳 | `router.hooks.test.tsx`、`router.a11y.test.tsx`、`routes/settings/*.test` | `/sessions` 索引 single 不渲 main；`/settings` 919/920、1023/1024 一致；★page 模式 `SidebarShowButton` 不渲染 |
| 路由/状态 | `workspace/routeSync.test.ts`、`store.test.ts`（改） | parse∘project 属性表；origin 单义；legacy 迁移一次无副作用；new-tab 独立 key/round-trip；★SessionPage 5 处导航 search 合并（真 navigate 断言）；supersede 保子路由；★persisted collapsed 不再驱动 page |
| 历史 | `workspace/workspace.navigation.test.tsx`（新，memory history） | 纯 URL 首帧；chat→file push；popstate（TanStack）折叠；工作台内 tab 不增历史；`leaveWorkspacePage` push/replace 分支；Telegram BackButton 序列 |
| 宿主/终端 | `workspace/workspace.ui.test.tsx`（扩）、`terminalRegistry.test.ts`（新）、`rust/crates/berry-hub/tests/terminal.rs` | ★不从 mock 侧判 mount：假 TerminalTab mount/release/disconnect spy；wide↔page、docked 折叠不重挂；★隐藏不 connect、不可见 RO 不 fit；★detach 断 socket 不发 close + 超时 release；★两终端并发 reattach 各带 `reattachKey` 回各 PTY；★pagehide 按 D7 |
| Tab 生命周期 | `workspace/tabs/tabs.test.tsx`（扩）、`workspace.tabbar.test.tsx`（新） | active 门控（api spy 无请求、iframe 卸载）；激活 refetch + 保留滚动/mode；状态入模型；★tab strip 60px/溢出/mask（jsdom clientWidth 400）；★overview trigger toggle 关闭；浮层夹紧/安全区 |
| 滚动 | `HappyThread.mobile-scroll.test.tsx`（扩）、`chatScrollMemory.test.ts`（新） | 隐藏帧不毁锚点；A↔B 记忆；★键盘：RO 改 clientHeight 且**不派发 scroll** → 重贴底；★隐藏帧 inset 不发布 0、复显先 inset 后 scroll；outline Tab 焦点不可进背后 + 流式不改 scrollTop；★pointer 只在 viewport 本体；★scrollend 缺失 300ms 兜底；★resetScroll 两种入口只由 memory 决定落点 |
| 停靠/宽度 | `SessionFilesPanel.test.tsx`（按 D9 改写 87-93）、`useSidebarResize.keyboard.test.tsx` | 触屏笔电 dock；iPad single；mql change 驱动；★aria-valuenow==渲染宽（920/1024/1200/1400 × 600/420/280）；拖拽写盘≤1；collapsed 不被 −748 夹 |
| Ledger | ★ `components/Bots/ledgerLayout.test.tsx`（新） | 1400 docked 工作台+账本 chat 内容宽 ≥420 且账本不压工作台；1000 视口规则；page 模式账本不盖工作台 |
| 清理 | `router.test.tsx` | 子路由只由 SidePaneHost 渲染；legacy 文件删除；无死 Provider；★`disposeWorkspaceStore` 有生产调用者断言 |
| e2e | `web/e2e/layout-*.spec.ts`（新） | 412×915、390×844 竖屏工作台（安全区/返回/滚动保持）、980×800 desktop-site、1280×800、1440×900、iPad 1366×1024；★根不滚（documentElement/body scrollHeight ≤ innerHeight） |

---

### 8.9 需拍板决策（布局专项 D1–D17）

| # | 决策 | 选项 | 修正后建议 |
|---|---|---|---|
| D1 | 移动工作台历史方案 | A URL push（chat→page 一次 push，页内 tab 切换 replace）；B 壳内 history.state；C 维持 replace | **A**（C 是 bug；B 与 URL 投影重复）。依赖 TanStack location + history.state 标记，不需自建 popstate 监听 |
| D2 | 窄屏隐藏聊天列实现 | A `display:none` + 显式保存/恢复（scroll/inset/anchor）；B 保留布局（visibility:hidden/opacity + inert） | **A 先行**；B 作为后续强化。两者都必须做隐藏帧守卫与 inset 不归零 |
| D3 | 工作台状态归属 | A session 级；B tabs 按 workspace 共享 + 偏好按 owner；C 混合 | **B 长期**；本轮若不做，固定 A 并删 workspace 迁移承诺 |
| D4 | 会话滚动记忆跨刷新 | A renderer 内存（ZCode）；B sessionStorage 跨刷新 | **A** 默认（刷新回底；一并消除与路由恢复冲突）；B 需用户明确要求 |
| D5 | 内层滚动条可发现性 | A 主滚动条隐藏不动；内层（纵向工具详情 + **横向代码/表格/图表**）thin 或 mask；B 全隐藏；C 恢复主滚动条 | **A**（范围扩到横向）；C 不做 |
| D6 | Composer 拓扑 | A 保留 overlay + `--berry-composer-inset`（修测量对象/展开/遮罩/底安全区）；B 改 ZCode sticky-in-viewport / 浮窗 `mb-[dock+12px]` | **A**；若 A 仍穿帮再评 B |
| D7 | 终端跨刷新语义 | A 持久化 terminal Tab + reattachKey 恢复；B `pagehide` 显式 close | **B**（无孤儿）；A 须与 reattachKey、hub 变更同批；无论 A/B，切会话/换根语义与 owner 生命周期必须统一 |
| D8 | 桌面 full-view | 不做 / 做 | **不做**（ZCode 仅桌面 Electron，普通 Web 与手机无入口） |
| D9 | 触屏笔电/二合一是否 dock | A 按主指针+容器/视口允许 dock；B `maxTouchPoints===0` 否决 | **A，但按 P0-1(d) 区分**：Windows 触屏笔电=desktop-web 允许 dock；iPadOS（Macintosh+touch）=tablet-web 单栏 |
| D10 | dock 阈值与 sidebar 自动收起 | A `CHAT_MIN 420 + HANDLE 4 + PANE_MIN 320` ⇒ 容器 ≥744（viewport≥1200）；B 保留 904；是否 360 级联 | **A + 不做级联**；选定后 JS/CSS/注释只能一套；配合 P0-1(b) 的“偏好宽度驱动 + 拖拽冻结” |
| D11 | 阈值与 compact 分档 | single 920 保留；compact 640 作 resolver 子档；compact-web 平台排除 | 保留 single 920；compact 由 resolver 输出（不得独立 matchMedia）；引入桌面平台排除 |
| D12 | 设置页覆盖保活 | A 本轮 overlay 保活；B 仅 scroll memory + 文档标注分叉 | **A**（仅从会话进入时保活；直达 /settings 不强依赖）；B 兜底 |
| D13 | 重型 Tab 数量上限 | A terminal/file 预览设上限 + LRU 关闭；B 仅诊断 | **A**（至少 terminal 上限；file 预览 LRU 或提示） |
| D14 | Terminal 进 recentClosed | A 纳入（重开=新 PTY）；B 保持排除并改文案 | **A**（与 ZCode 一致）；B 则必须改概览文案 |
| **D15（新）** | 发送后是否强制贴底（queue） | A 仅显式立即发送/Steer/立即发送按钮/rewind 触发（ZCode）；B 保持所有 accepted 发送贴底 | 建议 **A**；B 必须在文档声明有意分歧并保留现状测试 |
| **D16（新）** | shellKind 设备判据 | A 三档（desktop-web / tablet-web / mobile-web）+ 平台排除；B 仅 mobile/desktop | **A**（tablet 单栏不 dock，解决 iPad Pro 1366 冲突） |
| **D17（新）** | Bot ledger 与工作台 pane 的共存 | A 账本入布局 columns，与工作台互斥/同栏；B 打开账本自动收起工作台 pane；C 账本 always overlay 盖工作台 | 建议 **A 或 B**（禁止现状：chat 40px + 账本压工作台）；C 需产品接受覆盖 |

---

### 8.10 完成定义（修正版 DoD）

- **P0-1**：布局模式类 matchMedia/UA/screen/maxTouchPoints 否决只命中 `web/src/layout/*`（白名单 query 均注释用途）；resolver 纯函数输出 mode/columns；拖侧栏跨阈不翻转；首帧未实测不渲染 docked；Windows 触屏笔电 / iPad Pro 1366 / iPhone 桌面站点三行矩阵被测试钉住。
- **P0-2**：`wide↔page` 与 `session A↔B↔A` 下 `TerminalTab` 不 re-mount；`disposeWorkspaceStore` 有生产调用者；hub reattach 按 `reattachKey` 精确匹配且回落兼容；unmount 后 socket 断开或 owner 超时释放，无无界 PTY/socket；`pagehide` 按 D7。
- **P0-3**：page 顶栏含 `--route-safe-area-top` 与可访问返回；docked aside 顶边与 chat header 对齐；底安全区覆盖 page 容器与 composer 层；page 模式无 `SidebarShowButton` 压页。
- **P0-4**：`parse∘project` 属性测试通过；`/sessions/:id` 纯 URL 首帧不展开；`origin` 不再伪造；SessionPage 5 处导航不收起工作台、不吞 search；supersede 保子路由；legacy 迁移一次无副作用。
- **P0-5**：new-tab 有独立 route key 且 round-trip；chat→file push 可 Back 折叠；Telegram/浏览器 Back 序列一致；`leaveWorkspacePage` 两分支测试；首帧 gate（render spy）。
- **P0-6**：`collapsed` 分端（dock 偏好 vs page 路由）；width 写盘 ≤1/拖拽；`aria-valuenow==渲染宽`；auto-collapse 300ms 防抖 + 宽度守卫 + 模式守卫；清理闭环（删除/LRU/notFound/merged）。
- **P0-7/8**：隐藏帧不毁锚点、不把 inset 发布 0；A↔B 恢复阅读位置；**RO 高度 shrink（无 scroll 事件）重贴底**；`handleScroll` 无绕过优先级的直写；pointer 只在 viewport 本体；outline/pending 锁（focus trap + 暂停 follow + viewport lock）；无 `scrollend` 兜底；队列发送策略按 D15。
- **P1-13/14（新）**：账本进 columns 或互斥，任何组合下 chat 内容宽 ≥420 且不覆盖工作台；page 开关焦点迁移/还原正确。
- **回归**：既有 `workspace.ui.test.tsx`、`routeSync.test.ts`、`store.test.ts`、`HappyThread.mobile-scroll.test.tsx`、`useSidebarResize.keyboard.test.tsx`、`SessionFilesPanel.test.tsx`（按 D9 改写 87-93）、`router.a11y.test.tsx` 全绿；W0 的 matchMedia mock 与 harness 去 mock 化先落地。

---
