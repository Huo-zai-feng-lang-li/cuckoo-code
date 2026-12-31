# 需求索引

> 本文件由 scripts/build-docs-index.mjs 自动生成，请勿手改。
> 新增/更新需求后运行：npm run docs:index

| ID | 类型 | 标题 | 状态 | 分支 | 更新 |
|---|---|---|---|---|---|
| 001 | feature | [窗口地址栏](./001-address-bar.md) | done | feat/address-bar | 2026-09-21 |
| 002 | fix | [AI 回复中断的检测与自动重试](./002-interrupt-retry.md) | done | — | 2026-09-21 |
| 003 | feature | [工具调用执行遮罩](./003-tool-execution-mask.md) | done | feat/003-tool-execution-mask | 2026-09-21 |
| 004 | fix | [看门狗改为 SSE 流静默检测](./004-watchdog-stream-idle.md) | done | fix/004-watchdog-criteria | 2026-09-25 |
| 005 | refactor | [压缩改用「清 IDB + 刷新」获取完整历史](./005-compact-idb-refresh.md) | done | refactor/005-compact-idb-refresh | 2026-09-25 |
| 006 | refactor | [hook 性能优化（消除高频写入与 O(n²)）](./006-hook-perf.md) | done | refactor/006-hook-perf | 2026-09-25 |
| 007 | feature | [工具执行遮罩加「停止」按钮（取消回传）](./007-tool-mask-cancel.md) | done | feat/007-tool-mask-cancel | 2026-09-25 |
| 008 | feature | [启动时恢复最后活跃的窗口](./008-restore-last-window.md) | done | feat/008-restore-last-window | 2026-09-25 |
| 010 | refactor | [换行符处理对齐 dsh（LF 归一化）](./010-eol-normalize.md) | done | refactor/010-eol-normalize | 2026-09-25 |
| 011 | feat | [工具失败日志（仅开发版，长期保留）](./011-tool-error-log.md) | done | feat/011-tool-error-log | 2026-09-25 |
| 012 | feat | [Skill 支持（对齐 Claude Code，纯文件驱动）](./012-skills.md) | done | feat/012-skills | 2026-09-25 |
| 013 | feat | [窗口默认打开（多选）+ 记录大小位置](./013-window-auto-open.md) | done | feat/013-window-auto-open | 2026-09-25 |
| 014 | feat | [地址栏下方显示当前对话 token 量](./014-shell-token-bar.md) | done | feat/014-shell-token-bar | 2026-09-26 |
| 015 | feat | [token 按会话缓存 + 去掉高频轮询（改主进程推送）](./015-token-cache-no-poll.md) | done | feat/015-token-cache-no-poll | 2026-09-26 |
| 016 | feat | [子代理（Subagents，对齐 Claude Code）](./016-subagents.md) | done | feat/016-subagents | 2026-09-26 |
| 017 | feat | [快捷提示词（Snippets）——「提示词」页](./017-snippets.md) | in_progress | feat/017-snippets | 2026-09-29 |
| 018 | feature | [纯净对话模式（Harness 模式，类 Codex 体验）](./018-harness-mode.md) | doing | feat/017-harness-mode | 2026-10-02 |
| 020 | feature | [插件市场（GitHub topic 自动发现与安装）](./020-plugin-market.md) | review | feat/020-plugin-market | 2026-10-02 |
| 021 | feature | [窗口组（多账号限流轮换）](./021-window-groups.md) | done | feat/021-window-groups | 2026-10-05 |
| 022 | fix | [危险命令检测增强（前缀/通配符/长选项）](./022-dangerous-cmd-bypass.md) | done | fix/022-dangerous-cmd-bypass | 2026-10-06 |
| 022 | feature | [DSH 插件兼容（Cuckoo 里安装/运行 DSH 插件）](./022-dsh-plugin-compat.md) | in_progress | direct-on-master（直接 master 提交） | 2026-10-08 |
| 023 | fix | [edit 编辑混合换行符文件时保留未编辑区域](./023-edit-preserve-eol.md) | done | fix/023-edit-preserve-eol | 2026-10-06 |
| 024 | feature | [记忆系统 + 工作快照](./024-memory-snapshot.md) | draft | feat/024-memory-snapshot | 2026-10-06 |
| 025 | feature | [纯净模式真截断（从某条消息重开新会话）](./025-harness-true-truncate.md) | done | feat/025-harness-true-truncate | 2026-10-12 |
| 026 | feature | [源代码管理面板（Git 暂存/提交/撤销）](./026-git-panel.md) | done | feat/026-git-panel | 2026-10-12 |
| 027 | feature | [记忆功能内置化（从插件改为内置页）](./027-memory-builtin.md) | done | feat/027-memory-builtin | 2026-10-12 |
| 028 | feature | [Git 面板分支支持（显示当前分支 + 切换）](./028-git-branch.md) | doing | feat/028-git-branch | 2026-10-12 |
| 029 | feature | [活动栏图标拖拽排序](./029-activitybar-drag.md) | done | (直接主分支，用户要求) | 2026-10-12 |
| 030 | fix | [自动更新下载进度可见（状态栏进度条）](./030-update-progress.md) | done | (直接主分支，用户要求) | 2026-10-12 |
| 031 | feature | [纯净模式字号缩放（设置项）](./031-harness-font-zoom.md) | done | (直接主分支，用户要求) | 2026-10-12 |
| 032 | fix | [修复窗口偶发空白（缩放/拖宽才恢复）](./032-window-blank-fix.md) | done | (直接主分支，用户要求) | 2026-10-12 |
| 033 | feature | [窗口组切换提示（原因 + 来源→目标 + 结果）](./033-window-switch-notify.md) | done | (直接主分支) | 2026-10-12 |
| 034 | fix | [修复窗口组「转移对话」报错「IndexedDB 无该会话消息」](./034-switch-share-idb.md) | done | (直接主分支) | 2026-10-12 |
| 035 | feature | [Git 面板增强——提交历史 + 自动刷新](./035-git-history-refresh.md) | done | feat/035-git-history-refresh | 2026-10-13 |
| 036 | refactor | [统一项目规则目录到 .agents/rules/](./036-unify-agent-rules.md) | done | refactor/036-unify-agent-rules | 2026-10-13 |
| 037 | feature | [任务运行器（命令 / scripts / AI 后台命令统一管理）](./037-task-runner.md) | done | feat/037-task-runner | 2026-10-13 |
| 038 | feature | [Token 统计按窗口展示今日用量](./038-token-by-window.md) | done | feat/038-token-by-window | 2026-10-13 |
| 039 | fix | [任务停止态修复 + 运行后滚动 + 更新并发保护](./039-task-stop-and-update-guard.md) | done | fix/039-task-stop-and-update-guard | 2026-10-13 |
| 040 | fix | [任务输出剥离 ANSI 控制码](./040-strip-ansi-output.md) | done | fix/040-strip-ansi-output | 2026-10-13 |
| 041 | fix | [运行任务后滚动定位到刚运行的任务](./041-scroll-to-new-task.md) | done | fix/041-scroll-to-new-task | 2026-10-13 |
| 042 | fix | [子代理审查修复（更新门禁锁死 + 停止兜底 exitCode）](./042-review-fixes.md) | done | fix/042-review-fixes | 2026-10-13 |
| 043 | fix | [规则页保存提示撑坏布局（icon-only 按钮被改 textContent）](./043-rule-save-tip.md) | done | fix/043-rule-save-tip | 2026-10-13 |
| 044 | fix | [任务状态变更不自动刷新（isDestroyed 漏括号致通知永不推送）](./044-task-notify-missing-parens.md) | done | fix/044-task-notify-missing-parens | 2026-10-13 |
| 045 | fix | [列表卡片 hover 抖动 + 过渡过快的平滑修复](./045-hover-smooth.md) | done | fix/045-hover-smooth | 2026-10-13 |
| 046 | feature | [提交详情查看 diff（源代码管理）](./046-commit-diff.md) | doing | feat/046-commit-diff | 2026-10-13 |
| 047 | performance | [性能修复：token 统计同步 IO 放大 + 流式 stripToolBlocks O(n²)](./047-perf-token-stream.md) | doing | (直接主分支) | 2026-10-13 |
| 048 | performance | [harness 流式渲染节流（rAF 合并，消除 O(n²)）](./048-harness-stream-throttle.md) | doing | (直接主分支) | 2026-10-14 |
| 049 | feature | [提交详情 diff 结构化渲染（摘要卡 + 文件列表 + 行号 + 降噪）](./049-diff-structured.md) | doing | (直接主分支) | 2026-10-14 |
| 050 | fix | [工具窗口（openBrowserWindow）无法登录 Google（缺 UA 指纹修正）](./050-browser-window-ua.md) | done | fix/050-browser-window-ua | 2026-10-14 |
| 051 | refactor | [统一技能/MCP/规则目录到 .agents/ 标准规范并移除旧路径回退](./051-unify-agents-spec.md) | done | refactor/051-unify-agents-spec | 2026-10-15 |
| 052 | feature | [窗口切换迁移携带目标/计划 + 启动提示](./052-switch-migrate-goal-plan.md) | done | feat/052-switch-migrate-goal-plan | 2026-10-15 |
| 053 | performance | [远程手机端性能：流式全量广播/渲染 O(n²) + serveStatic 同步 IO](./053-remote-stream-perf.md) | done | perf/053-remote-stream-perf | 2026-10-15 |
| 054 | performance | [harness 流式渲染 O(n²) + 历史持久化全量同步写卡顿](./054-harness-perf.md) | done | perf/054-harness-perf | 2026-10-15 |
| 055 | fix | [窗口组下拉配色 + 窗口名编辑 + 手机端 AI 尾部签名](./055-window-rename-and-pwa-signature.md) | done | fix/055-window-rename-and-pwa-signature | 2026-10-15 |
| 056 | fix | [审计整改：053 dataset.raw O(n²) + 054 增量标记脱钩丢字](./056-audit-rectify-perf-cache.md) | done | fix/056-audit-rectify-perf-cache | 2026-10-16 |
| 057 | fix | [二次审计整改：056 R1（stop/error 尾帧仍丢）+ 055 小瑕疵](./057-audit-rectify-r2.md) | done | fix/057-audit-rectify-r2 | 2026-10-16 |
| 058 | feature | [限流自动切换改系统级浮窗告警（原 harness 内弹窗看不见）](./058-switch-alert-window.md) | done | feat/058-switch-alert-window | 2026-10-16 |
| 059 | fix | [Harness 卡"生成中"—— aiGenerating 置位后无可靠复位时机](./059-harness-busy-stuck.md) | done | fix/059-harness-busy-stuck | 2026-10-16 |
| 060 | fix | [手机远程修复：思考同步 + 自动折叠 + 重连状态同步 + remote-mode 广播](./060-remote-think-sync.md) | done | fix/060-remote-think-sync | 2026-10-16 |
| 063 | fix | [手机远程卡"正在生成回复"—— 缺少权威生成状态兜底](./063-remote-busy-stuck.md) | done | fix/063-remote-busy-stuck | 2026-10-16 |
| 064 | fix | [手机远程稳定性：隧道自愈 + 半开丢消息 + 后台保活](./064-remote-stability.md) | done | fix/064-remote-stability | 2026-10-16 |
| 065 | fix | [工具结果回传偶发丢失（模型停下）—— observer 层重试 + 发送校验](./065-tool-result-retry.md) | done | fix/065-tool-result-retry | 2026-10-16 |
| 066 | fix | [子代理审计：完成通知隔离 + tools 白名单生效 + 通知精确化](./066-subagent-audit.md) | done | fix/066-subagent-audit | 2026-10-16 |
| 067 | fix | [用户记忆稳健性 + 上下文耗尽续接智能化](./067-memory-compact-audit.md) | done | fix/067-memory-compact-audit | 2026-10-16 |
| 069 | feature | [压缩续接会话继承/生成标题（消除工作区 UUID 显示）](./069-compaction-title.md) | done | feat/069-compaction-title | 2026-10-16 |
| 070 | feature | [纯净模式生成中禁用工作区其他会话切换 + package.json 脚本默认折叠](./070-ws-busy-disable.md) | done | feat/070-ws-busy-disable | 2026-10-16 |
| 071 | fix | [思考阶段 TPS 显示 -- （只估算正文，忽略思考内容）](./071-tps-think.md) | done | fix/071-tps-think | 2026-10-16 |
| 072 | feature | [活动栏图标显隐设置 + Token 图标统一 + 通知浮窗高度自适应](./072-ui-fixes.md) | done | fix/072-ui-fixes | 2026-10-16 |
| 073 | fix | [通知浮窗图片按真实比例完整显示 + 进度条渐变](./073-notif-pic-progress.md) | done | fix/073-notif-pic-progress | 2026-10-16 |
| 074 | fix | [Git 提交历史高度自适应铺满底部 + 技能 chip 有文字时被吞](./074-git-history-skill-chip.md) | done | fix/074-git-history-skill-chip | 2026-10-16 |
| 075 | fix | [tooltip 改独立窗口（不被 AI 视图遮挡）+ Git 布局 + Token 图标还原](./075-tooltip-git-token.md) | done | fix/075-tooltip-git-token | 2026-10-16 |
| 076 | feature | [新建对话 loading 遮罩 + 新建耗时优化 + tooltip 回归 DOM + 设置页图标折叠 + 通知摘要优化](./076-newconv-loading-and-optimize.md) | done | master（直接主分支） | 2026-10-16 |
| 077 | feature | [更新弹窗重设计（版本号 + 更新日志 + 品牌化浮窗）](./077-update-popup-redesign.md) | done | feat/077-update-popup-redesign | 2026-10-17 |
| 078 | feature | [纯净模式提示词增强](./078-prompt-enhancer.md) | done | (直接主分支) | 2026-10-17 |
| 081 | fix | [打开窗口/会话自动滚动到底部](./081-auto-scroll-to-bottom.md) | done | (直接主分支) | 2026-10-18 |
| 082 | fix | [修复纯净模式历史消息编辑未生效缺陷](./082-fix-harness-history-edit.md) | done | (直接主分支) | 2026-10-18 |
| 083 | fix | [修复停止生成：误点发送按钮 + 假成功](./083-fix-remote-stop.md) | done | fix/083-remote-stop | 2026-10-18 |
| 084 | perf | [远程提速（静态资源缓存 + 重连/同步优化）与移除手机传图](./084-remote-speedup.md) | in_progress | feat/084-remote-speedup | 2026-10-19 |
| 085 | fix | [右侧对话导航滚轮失效（hover 强制正文滚底 + 导航自身压扁不可滚）](./085-conv-nav-scroll.md) | done | feat/086-remote-fixes-and-nav | 2026-10-19 |
| 086 | perf | [远程两项关键修复（同步渲染批量提速 + 静态资源 URL 版本化）](./086-remote-two-fixes.md) | done | feat/086-remote-fixes-and-nav | 2026-10-19 |
| 088 | fix | [修复格式误报（XML/JSON 工具调用误判正常讨论文本）](./088-format-false-positive.md) | done | fix/088-format-false-positive | 2026-10-23 |
| 094 | fix | [远程扫码按钮布局修复 + APK 固定签名（支持覆盖升级）](./094-remote-scan-layout-and-apk-signing.md) | done | fix/094-remote-scan-and-apk-signing | 2026-10-29 |
| 095 | fix | [子代理窗口泄漏远程事件导致手机误报「已停止生成」](./095-subagent-remote-leak.md) | done | fix/095-subagent-remote-leak | 2026-10-29 |
| 096 | fix | [手机端「已停止生成」气泡在正常任务结束时误报](./096-remote-stop-bubble.md) | done | fix/096-remote-stop-bubble | 2026-10-29 |
| 097 | fix | [手机 APK 通知小图标改用 Cuckoo 品牌图标](./097-remote-notify.md) | done | fix/097-remote-notify | 2026-10-29 |
| 098 | feat | [工具执行反馈闭环（遮罩超时兜底 + 纯净模式秒数 + 发送阶段计时复用）](./098-tool-exec-feedback.md) | done | feat/098-tool-exec-feedback | 2026-10-29 |
| 099 | feat | [Android 应用图标可切换（activity-alias 方案，4 套可选）](./099-android-app-icon.md) | done | (直接主分支) | 2026-10-29 |
| 099 | fix | [修复附件上传后的无谓盲等（删除 attachDelay 配置项）](./099-attach-upload-blind-wait.md) | done | fix/099-attach-upload-blind-wait | 2026-10-29 |
| 100 | fix | [浏览器指纹一致性加固（降低账号风控风险）](./100-fingerprint-hardening.md) | done | fix/100-fingerprint-hardening | 2026-10-31 |
| 101 | fix | [手机端执行胶囊遮挡输入框 + 后台回来计时秒数爆炸](./101-remote-exec-pill-timer.md) | done | fix/101-remote-exec-pill-timer | 2026-10-31 |
| 102 | feature | [纯净模式输入框宠物（气泡互动 + 可拖动）](./102-harness-pet.md) | done | (直接主分支，用户要求先做最优端且不提交) | 2026-11-02 |
| 103 | fix | [工具结果回传文案拟人化（降低服务端内容特征识别）](./103-tool-result-humanize.md) | done | fix/103-tool-result-humanize | 2026-11-02 |
| 104 | fix | [手机端「延迟发送」永久卡死（终态事件被窗口过滤丢弃）+ 手机宠物气泡间距过高](./104-remote-terminal-reset.md) | done | (直接主分支，用户要求先真机验证，不提交) | 2026-11-02 |
| 105 | fix | [桌面宠物窗口透明区域拦截鼠标点击（未开 setIgnoreMouseEvents）](./105-desktop-pet-mouse-passthrough.md) | done | fix/105-desktop-pet-mouse-passthrough | 2026-11-03 |
| 106 | fix | [桌面宠物浮窗在「结果待发送」阶段动画卡死不动](./106-desktop-pet-send-anim.md) | done | fix/106-desktop-pet-send-anim | 2026-11-04 |
| 107 | fix | [DeepSeek 官方 SSE 协议升级导致频繁误判为请求失败与自动重试](./107-deepseek-sse-protocol-adapt.md) | completed | fix/107-deepseek-sse-protocol-adapt | 2026-11-08 |
| 108 | feature | [每窗口独立代理与浏览器指纹伪装（代理 + 时区/语言/位置 + WebRTC）](./108-per-window-proxy.md) | completed | feat/108-per-window-proxy | 2026-11-09 |
| 110 | feature | [原生物理级发送防封、自适应认知延迟与智能提示词放权](./110-native-input-adaptive-delay-and-smart-prompts.md) | done | feat/110-native-input-adaptive-delay-and-smart-prompts | 2026-11-10 |
| 111 | fix | [认知节奏发送管线与延迟配置合规加固](./111-cognitive-delay-pipeline.md) | done | feat/111-cognitive-delay-pipeline | 2026-11-10 |
| 112 | fix | [编辑恢复、显示几何与代理切换一致性](./112-runtime-consistency.md) | done | fix/112-runtime-consistency | 2026-11-10 |
| 113 | feature | [停止双向同步、新会话开关预设与指纹字段清理](./113-stop-sync-and-session-preset.md) | done | feat/113-stop-sync-and-session-preset | 2026-11-10 |
| 114 | fix | [发送延迟分布改造与默认值统一](./114-send-delay-distribution.md) | done | feat/114-send-delay-distribution | 2026-11-10 |
| 115 | fix | [长文本回传改走附件通道（降低脚本特征）](./115-long-text-attachment.md) | doing | fix/115-long-text-attachment | 2026-11-10 |
| 116 | feat | [接续发送与暂停闭环及上下文阈值切换](./116-context-switch-and-send-closure.md) | completed | fix/115-long-text-attachment | 2026-11-11 |
| 117 | fix | [排除 Cloudflare 挑战域名注入与 RTC 实例属性隐身](./117-cf-turnstile-bypass.md) | done | fix/115-long-text-attachment | 2026-11-11 |
| 118 | fix | [纯净模式发送状态同步与长文本/初始化提示词附件通道修复](./118-pure-mode-status-and-prompt-attachment.md) | done | fix/117-pure-mode-status-and-prompt-attachment | 2026-11-11 |
| 119 | refactor | [初始化提示词上下文瘦身（规则去重 + 技能路径压缩）](./119-context-slim.md) | doing | refactor/119-context-slim | 2026-11-12 |
| 120 | refactor | [CHANGELOG 按月拆分 + 内容规范收紧](./120-changelog-split.md) | doing | refactor/120-changelog-split | 2026-11-13 |
| 121 | feat | [纯净模式代码块增强（语法着色 + 独立复制）](./121-harness-code-block-enhance.md) | done | feat/121-harness-code-block-enhance | 2026-11-13 |
| 122 | refactor | [系统提示词工具段去重（api.d.ts JSDoc 压缩 + 删除 TOOLS_LIST）](./122-prompt-dedup.md) | done | refactor/122-prompt-dedup | 2026-11-16 |
| 123 | refactor | [提示词与工具回填的 4 万字输入上限防护（总预算 + 降级阶梯）](./123-prompt-budget.md) | doing | refactor/123-prompt-budget | 2026-11-16 |
| 124 | fix | [手机端宠物补齐延迟状态同步](./124-mobile-pet-delay-sync.md) | done | fix/124-mobile-pet-delay-sync | 2026-11-17 |
| 127 | fix | [登录/运行环境特征修复（阶段 1+2：指纹、UA 与登录页隔离）](./127-env-fingerprint-hardening.md) | doing | fix/127-env-fingerprint-hardening | 2026-11-23 |
| 128 | fix | [纯净模式长暂停结束后的发送状态顺序修复](./128-harness-send-state-order.md) | doing | fix/127-env-fingerprint-hardening | 2026-11-23 |
| 129 | fix | [Chrome UA-CH 品牌 GREASE / 顺序与高熵字段一致性修复](./129-ua-ch-brand-grease.md) | doing | master | 2026-11-23 |
| 130 | fix | [preload 控制台日志降噪（生产静默，保留错误）](./130-preload-console-noise.md) | done | master | 2026-11-24 |
| 131 | feature | [API Key / OpenAI 兼容接入（保留网页 Provider 与窗口自动化）](./131-api-key-transport.md) | implemented | feat/131-api-key-transport | 2026-11-24 |
| 132 | feature | [API 连接设置支持 xhigh / max 推理档位](./132-api-reasoning-effort-levels.md) | implemented | 未切分支（master 直接改） | 2026-11-29 |
| 133 | refactor | [compaction 迁至 bridge 层并改为注入](./133-layering-compaction.md) | done | refactor/layering-compaction | 2026-12-02 |
| 135 | fix | [cuckoo-js 回填协议健壮性（多块结构/退出码/思考/usage/停止）](./135-cuckoo-js-protocol-robustness.md) | done | refactor/layering-compaction | 2026-12-02 |
| 137 | fix | [最大输出放宽到 64K 与总超时 30 分钟](./137-max-output-64k.md) | done | fix/137-max-output-64k | 2026-12-08 |
| 138 | doc | [API 模式最优配置与上下文策略](./138-api-context-policy.md) | done | fix/137-max-output-64k | 2026-12-08 |
| 139 | feature | [API 模型元数据自动回填与新窗口继承连接](./139-api-model-meta-autofill.md) | done | fix/137-max-output-64k | 2026-12-08 |
| 140 | feature | [API 模式自动上下文摘要](./140-auto-compaction.md) | done | feat/140-auto-compaction | 2026-12-08 |
| 141 | fix | [API 模式任务结束补完成通知](./141-api-task-notification.md) | done | feat/141-api-task-notification | 2026-12-08 |
| 142 | fix | [API 子代理工具轮数跟随父代理配置](./142-subagent-follow-parent-rounds.md) | done | feat/142-subagent-follow-parent-rounds | 2026-12-08 |
| 143 | fix | [PowerShell 管道输出 UTF-8 乱码](./143-pwsh-utf8-console.md) | done | fix/143-pwsh-utf8-console | 2026-12-08 |
| 144 | fix | [全链路文本编码加固](./144-encoding-hardening.md) | done | fix/144-encoding-hardening | 2026-12-08 |
| 145 | feature | [API 上下文预算可见性（设置弹窗实时提示 + 状态栏容量显示）](./145-api-budget-visibility.md) | done | feat/145-api-budget-hint | 2026-12-09 |
| 146 | feature | [API 会话模型总结标题 + 子代理卡片展开](./146-api-session-title-and-subagent-card.md) | done | feat/146-api-session-title | 2026-12-09 |
| 147 | feature | [API 会话标题提前生成](./147-api-title-earlier.md) | done | feat/147-api-title-earlier | 2026-12-10 |
| 148 | fix | [子代理超时/取消时保留执行轨迹](./148-subagent-trace-on-timeout.md) | done | fix/148-subagent-trace-on-timeout | 2026-12-10 |

共 132 个需求。
