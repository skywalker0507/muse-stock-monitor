# Data Plan

## Context provenance
- `核心长期投资：GOOG、MSFT、QQQ / QQQM、SPY / VOO；重点机会观察：NVDA、AMD、AVGO、AMZN、META、AAPL、MU` (prior user statement; verbatim request section 1 — seeds the default watchlist exactly as given, user-editable in UI)
- `市场风险指标：VIX、纳斯达克100、标普500、美国10年期国债收益率、美元指数 DXY、美联储利率预期、CNN Fear & Greed Index` (prior user statement; defines the market-indicator panel; unavailable ones are labeled 不可用, never fabricated)
- `所有报告使用简体中文。股票价格使用美元。不得编造行情、财务数据、估值或新闻。无法获取的数据明确标记为不可用。` (prior user statement; governs all copy, null handling, and provenance labels)
- `允许我手动录入持仓数量、成本价和投资周期` (prior user statement; positions start EMPTY — user-entered only, no sample holdings)
- Refresh trigger from build brief: `每个美股交易日盘后更新一次，北京时间约04:30（冬令时）` (drives the single scheduled refresh)
- MEMORY.md commitment (updated during this build): 盘前/盘中/周报节奏由主代理的后台任务承担；本 artifact 负责持久化监控中心 + 每日盘后刷新，盘中高频监控的平台限制在「系统状态」页如实说明。

## Tested sources
### ctx.tool.finance_ticker (primary quotes + history)
**Used by**: refreshMarket, addSymbol validation, getSymbolDetail
**Test command**: `bun /opt/muse/assets/spaces/ts-runtime/dist/probe-ctx.js < /tmp/probe-finance.ts` (and probe2–5)
**Sample output**: GOOG instrument {price 270.98, prev close 276.58, change_percent -2.0247, market cap 3.48T, PE 14.78, beta 1.2467, 52w high 408.61 / low 264.22, market_status closed, as_of ISO}; QQQ {price 633.93, chg -0.6535%}; NVDA interval 1d since 2025-06-01 → 260 daily points (2025-11-12…2026-11-24) — enough for MA20/50/200, RSI(14), 20/60-day and 52-week drawdowns computed server-side.
**Processing**: one call per symbol via Promise.all; indicators computed deterministically from daily closes/highs; every row stores as_of + source label; null fields render as 不可用.
**Symbol resolution limits (probed)**: `^VIX`/`^GSPC` rejected (single-ticker only); `VIX`,`NDX`,`DXY` → matched none; `TNX` → wrong Italian stock (rejected); `SPX`/`US500` → SPX500/USD (S&P 500 quote, 7220.4); `NAS100` → NAS100/USD (Nasdaq-100 quote, 26190). So 标普500/纳斯达克100 use SPX/NAS100 quotes labeled as index quotes; SPY/QQQ ETF rows provide the tradable cross-check.

### ctx.tool.web_search (+ ctx.inference distillation)
**Used by**: refreshNewsEarnings (major news per symbol, earnings calendar, VIX / 10Y yield / DXY / Fear & Greed values), generateReport drafting
**Test command**: probe-ctx snippet calling ctx.tool.web_search('NVDA earnings date next report November 2026')
**Sample output**: 8 results with title/url/source/snippet/published_at; Zacks result carried a concrete confirmed report date + consensus EPS — distillation into typed rows is viable.
**Processing**: search snippets distilled by ctx.inference.complete with a strict schema; values that cannot be grounded are stored as null and displayed 不可用; news deduped by URL hash; every news/earnings row keeps its source URL verbatim.

## 第二轮迭代核查（2026-11-26，probe-ctx 实测）
- **MSFT**：finance_ticker 当前可正常返回（$489.93，as_of 2026-11-25 收盘）；v1 失败为瞬时故障。修复：报价拉取加一次重试，运行记录写明每个失败标的的具体原因。
- **GOOG 52 周高/低**：行情源 instrument.week_52 返回 408.61/264.22（GOOGL 口径，错误）；GOOG 自身近 252 日日K计算为高 404.47、低 262.27（低点日 2026-11-20），与用户核查的 Finnhub 值一致。修复：52 周高/低一律由本标的近 252 个交易日日K（high/low）并入当日行情高/低确定性计算，并保存极值日期；quotes.week_52 字段不再采用。
- **MU 52 周低**：同一日K口径计算为 212.36（2025-11-24），介于旧值 192.59（instrument 字段）与 MarketBeat 221.69 之间；按用户要求以日K口径为准并在详情页标注极值日期，不静默采用无依据数值。
- **AVGO 52 周低**：日K截至 11-24 + 当日（11-25）行情低点并入后可得 278.00，口径已覆盖。
- **指数 SPX/NAS100**：finance_ticker 只能解析到 OANDA 差价合约 SPX500/USD、NAS100/USD（7221/+0.62% 等），与真实指数收盘（SPX 7182.78 -0.25%、纳指100 26046.90 -0.64%，2026-11-25）不符，结构化通道无真实指数（^GSPC/^NDX 被拒）。修复：SPX/NAS100 改与 VIX/TNX10Y/DXY/FEAR_GREED 一起走定向搜索提炼（指数收盘口径），提炼提示明确禁止用 CFD 冒充指数；每次尝试记录 last_attempt_at，成功记录 fetched_at，取不到显示不可用。
- **交易日历**：NYSE 2026/2027 休市与提前收盘日内置于代码（确定性），夏令时按法定规则（3 月第二个周日–11 月第一个周日）计算并与 Intl 美东偏移交叉校验：2026 为 03-08–11-01，2027 为 03-14–11-07（注：用户简报写 2027 夏令时止于 10-31，与法定规则不符——2027-11-01 是周一，第一个周日是 11-07；页面按规则计算并明示区间）。
- **预警状态机**：alert_state 表保存 prev_value/fired_level/last_fired_at；跨越才触发、同日同指标只留最高等级（插入前删除低等级旧条）、冷却 VIX/异动/指数 6h、回撤 24h、跌回恢复；迁移 0003 删除旧的同日重复 VIX 预警（每日期只留最高阈值一条）。
- **报告降级**：generateReport 的 AI 调用加 timeout_secs=240 并 try/catch；失败时以已存储数据确定性生成事实汇总报告，失败原因写入报告正文与 refresh_runs.detail。
- **定时任务**：Space 自带任务 mei-gu-postmarket-refresh 已由主助手改为每日 05:30 Asia/Shanghai（space_action → scheduledRefresh，cron.view 已核实），space.json 记录同步为 05:30，未改回 04:30。scheduledRefresh 增加交易日历守卫：休市日跳过并记录原因。

## 第三轮迭代（2026-11-26 晚，P0–P4 优化）
- **P0 会话日期**：盘前/盘后报告会话日期一律由确定性交易日历决定（盘前 = 运行时刻美东当日；盘后在北京时间 05:30 运行对应美东前一日 16:30，会话日期即该美东日期）。会话日非交易日时 scheduledRefresh 与 generateReport（daily/premarket）只写一条 refresh_runs「休市跳过」记录，不刷新、不生成报告，绝不提前生成下一交易日报告（修复 11-27 盘前报告提前 24 小时生成的问题）。`calendarInfo(date)` 输出交易日/休市原因/提前收盘/夏令时/开收盘 ET 与北京时间对照；报告顶部固定写明会话日期、生成时间（美东+北京时间）、市场状态与数据时效。
- **P0 52 周窗口**：refreshSymbol 的 52 周窗口改按日历日期截取（as_of 所属交易日往前 364 天，date ∈ [as_of-364, as_of]），不再 `bars.slice(-252)`。MU 应由 212.36（2025-11-24，窗口外）修正为 221.69（2025-12-17），回撤 -52.09% 不变；daily_bars 中 2025-11-21 的 low=192.59 在窗口外自然排除，未删数。dd252 另按近 252 个交易日高点独立计算。
- **P0 指数涨跌幅验算**：indicator 提炼 schema 新增 prev_close；写入 SPX/NAS100 前用 (value-prev_close)/prev_close 验算，无前收时用上一交易日存储值验算（as_of 恰为已存 as_of 的下一交易日时），与提炼值差 >0.05pp 以验算为准并在 note 标注。NAS100 正确值 -0.64%（(26046.90-26214.17)/26214.17），库中旧值 -0.66% 为未验算的文本提炼。
- **P0 行情时效**：dashboard 每标的返回 quoteSession（as_of 所属交易日）与 delayLabel（盘中报价可能延迟约15分钟 / 收盘价（日期）），由 as_of 与市场阶段确定性计算；期货不进入个股通道，报告只许写「期货指示方向」。
- **P0 新闻溯源**：新闻保留原文链接与发布时间；无发布时间时页面与报告标注「来源待核实」，不用抓取时间冒充。
- **P1 基本面**：新增 fundamentals 表（迁移 0004）：refreshNews 时逐标的定向搜索 + 提炼 PE / Forward PE / 历史 PE 分位 / 最近财报（营收·净利润·EPS）/ 指引 / 盈利预期变化；仅存有依据的字段，缺失显示不可用。PE 不从 finance_ticker 的 summary 文本解析（该字段为 display-only，且结构化字段不含 PE）。支撑/压力位由 MA 与前期高低点确定性计算（indicators.support/resistance），标注为参考位非预测。
- **P2 关注清单与持仓分类**：报告附录由代码确定性生成：关注清单按回撤/波动/RSI/财报临近打分取 3–5 个，逐项含观察区间（MA/支撑位依据）、确认信号、失效条件、与上次判断对比；持仓按阈值规则分持有/加仓观察/止盈观察/减仓观察，空仓写「持仓未录入，无法分类」；全文不写买卖结论。
- **P3 预警生命周期**：alerts 新增 event_type（intraday/close/recovery）、status、state_key、first_triggered_at、peak_value、current_value（迁移 0004）；刷新时维护当前值/峰值，跌回阈值写恢复事件并标记已恢复，scheduledRefresh 为仍触发的状态补记收盘状态事件（同键同日一条）。报告新增「与上一份报告对比」一节（新增预警/新闻/≥2% 价格变化，无变化只写一行）。
- **P3 判断跟踪**：新增 judgments 表（迁移 0004）：报告关注清单逐标的写入（同标的同会话日去重），updateJudgmentPerformance 用日线确定性补算判断后 1/5/20 个交易日涨跌幅；页面新增「判断跟踪」页签，含手动记录判断入口。不编造历史判断（表从本轮起积累）。
- **P4 核心摘要**：报告开头由代码模板生成 ≤300 字核心摘要（风险等级/最重要新增事件/最值得关注/需避免的风险/关键观察指标），邮件正文引用本节即可，详细分析留在 Space。

## 第四轮迭代（2026-11-27，第一轮自主改进 IMP-001～005）
- **IMP-001 分组**：迁移 0005 把 QQQM/VOO 的 grp 修正为 core；addSymbol 默认分组改为按 DEFAULT_WATCHLIST 判定（核心清单→core、机会清单→opportunity、其余→custom），修复此前一律 custom 的根源。
- **IMP-004 过期预警**：refreshMarketInternal 末尾加回撤预警数值时效校正——回撤类预警标题内嵌数值与当前 indicators.dd52 偏差 >0.5pp 时自动更新标题为当前值，detail 追加校正说明保留原数值；存量 GOOG 预警（33.7% vs 33.0%）在下一次行情刷新时自动校正。
- **IMP-002 财报/PE 校验**：fundamentals 新增 pe_period/pe_source/pe_valid/pe_note/eps_period/quality_note（迁移 0005）。提炼 schema 新增 pe_period/eps_period/revenue_period，提示要求如实标注期间；validateFundamentals 确定性校验：缺期间不可用；PE 0–500、季度 EPS |x|≤50、季度营收 ≤市值 25%、TTM 营收 ≤市值；PE≈价格/EPS(TTM) 偏差 >15% 不可用、季度 EPS 高于 TTM 推算值不可用；无财报事件时 PE/EPS/营收连续两次变化 >10% 不可用并写 refresh_runs kind=quality 数据质量日志。存量值仅在 pe_period/eps_period 非空（曾通过校验）时沿用，GOOG EPS 19.15、NVDA 营收 361.81B 等旧口径存量不直接沿用。
- **IMP-003 超时隔离**：refreshNewsInternal 重构为四步（新闻/财报/基本面/市场指标）经 runStep 并行隔离执行，单步失败 60 秒后自动重试一次；每步独立写 refresh_runs 记录，失败记录写明原因与下次重试时机；单条搜索失败返回空不拖垮整段；汇总记录含分步结果，refreshNews 响应新增 steps。
- **IMP-005 系统演进**：新增 evolution_items 表（迁移 0005，编号/标题/状态/优先级/影响/证据/方案/验收标准/结果/发现时间），EVOLUTION_SEED 补种 IMP-001～012（001–005 已部署、006–012 待办，onConflictDoNothing 不覆盖后续状态）；getEvolution 返回版本、基于真实运行记录的健康状态、任务池、变更日志（v1–v6）、测试结果、下一阶段计划与数据质量日志；客户端新增「系统演进」页签。

## 第五轮迭代（2026-11-27，IMP-003 修复：取消调用内等待重试）
- **问题**：第四轮的 runStep 单步失败后在调用内 `sleepMs(60000)` 等待重试一次，60 秒等待 + 四步耗时必然超过 120 秒 worker 上限，实测单次 refreshNews 整体超时，调用方拿到整段失败。
- **修复**：删除调用内等待重试（sleepMs 移除）。单步失败立即写一条失败运行记录（失败步、失败原因、下次重试时间——由 nextNewsRetryLabel 按每日北京时间 05:30 定时全量刷新计算，手动触发可随时重试），继续其余步骤。
- **下次触发优先重试**：每次 refreshNewsInternal 启动时扫描最近 60 条 kind=news 运行记录，取每步最近一条分步结果，最近为失败的步骤列入 pendingRetry，本次优先启动、运行记录写「重试成功/重试仍失败」、汇总标注重试。
- **分步汇总**：stepOutcomes 扩展为 {step, ok, detail, durationMs, count, retry}，refreshNews 响应 steps 同步扩展；市场指标步改为返回实际落库指标个数作为 count。单次调用返回汇总而非超时。

## 第六轮迭代（2026-11-27，v8：Codex 首版合并，用户已明确同意运行该外部代码）
- **来源**：GitHub 公开仓库 skywalker0507/muse-stock-monitor，main 分支提交 644f1d9（PR #1：ce5aa96、ae59c67、4dd2b2f）。以正式库 v7 为基线合入，未用仓库文件整体覆盖；仓库的 drizzle/0004、0005 与正式库冲突，重新编号为 0006（五张投资表 + 索引 + 心跳表）与 0007（三列新增 + 存量回填）。scripts/ 与 tests/ 未合入 Space；INVESTMENT_MONITORING.md 已合入并注明迁移编号映射。
- **新增模块**：server/src/investment.ts（10 个 Action：getInvestmentTargets、saveInvestmentPlan、scanInvestmentPrices、importInvestmentEvents、recordInvestmentMailHeartbeat、getInvestmentOverview、queueInvestmentMailTest、claimInvestmentMail、recordInvestmentMail、confirmInvestmentMail）、market-evidence.ts（validatedQuote/validatedHistory/compatiblePreviousClose/secureSourceUrl）、investment-health.ts（心跳与健康视图）；client/src/investment.tsx（投资信号页签，?view=investing 深链）；client/index.html 改 lang="zh-CN" 并去掉 user-scalable=no。
- **证据校验接入 v7 刷新路径**：refreshSymbol 的报价改经 validatedQuote（实测 finance_ticker 信封含 instrument.symbol/currency=USD/resolved.matched=exact，校验可正常通过），日线改经 validatedHistory（≤最近已收盘交易日、同日冲突整日剔除）并写 verified_at_ms；52 周窗口仍按 v4 的日历 364 天口径、dd252/支撑/压力保留。dashboard 只展示 observed_at_ms 非空报价、与报价观测时间一致的指标行、已验证日线。
- **存量回填（迁移 0007）**：quotes.observed_at_ms ← 自身 updated_at；indicators.quote_observed_at_ms ← 对应 quotes.observed_at_ms（保证与看板一致性门槛对齐）；daily_bars.verified_at_ms ← 迁移时刻（存量日线均由既有确定性管线自同一来源写入、(symbol,date) 唯一无冲突，一次性追认）。
- **明确保留未采纳的 Codex 改动**：不删 DXY/恐惧贪婪（用户指标面板要求，继续标不可用）；不改 NYSE 日历（删 2026-07-02/2027-12-23 提前收盘与 v4 口径冲突）；不替换 v7 的 refreshNews 四步隔离、generateReport 会话日期/核心摘要/判断写入、scheduledRefresh 休市只写跳过记录、evalCrossing/预警生命周期语义。采纳：removeSymbol 改为仅取消关注（保留行情/日线/持仓监测，界面文案已同步）；refreshMarket 新增 warnings 汇总与 partial 状态；addSymbol 改用 validatedQuote 验证；getSymbolDetail 日线限已验证、财报限未来。
- **界面**：采用 Codex 精简外壳（吸顶实色标题栏 + 底部四导航，无毛玻璃/平滑滚动，v5 闪屏修复不回退）与 theme.css 的 monitor-* 类；v7 的「判断跟踪」「系统演进」页签移植进设置菜单，报告页签补回「盘前」筛选。

## 第七轮迭代（2026-11-27 晚，v9：「投资信号」页找不到的导航修复）
- **问题**：用户反馈找不到「投资信号」页并附截图。核查 v8 源码：`InvestmentCenter` 页面本身存在且正常，但入口只有首页「今日关注」标题旁的小号文字链接、条件横幅与 `?view=investing` 深链；底部四导航（首页/自选/持仓/报告）与设置菜单（监控规则/系统状态/判断跟踪/系统演进）均无此项，用户无从发现。
- **修复**：底部导航增为五页签，新增一级页签「投资信号」（`TABS` 加 `investing`，theme.css 导航网格改 `repeat(5, …)` 并收窄导航按钮水平内边距防四字标签溢出）；设置菜单同步新增「投资信号」项；`activeTab` 映射改为 investing 页签自身高亮、plan（投资计划编辑）归属 investing 高亮。页面内容、数据与监测逻辑未动；正式库 GOOG 投资计划（investment_plans 1 行）不受影响。

## 第八轮迭代（2026-11-28，v10：IMP-014 判断跟踪表现始终为空）
- **根因（probe-ctx 实测）**：finance_ticker 的 history 通道滞后一个交易日——2026-11-27（感恩节后提前收盘日）收盘后，MU/NVDA 的 history 仍只到 2026-11-25（11-26 感恩节休市正确缺失），11-27 收盘价（MU 646.95，+7.6008%；NVDA 150.49，+0.7971%）只存在于报价快照。refreshSymbol 仅从 history 写 daily_bars，导致最近已收盘交易日缺 bar；updateJudgmentPerformance 按 judgedDate 之后取 bar 永远落空，ret1d/ret5d/ret20d 全为 null；且 refreshMarket 里的 catch 无声吞掉异常、无运行记录，长期无人察觉。
- **修复一（收盘 bar 补写）**：refreshSymbol 在 history 写入后，若报价所属交易日（由报价 as_of 按市场阶段归属）已收盘（<= lastClosedTradingDay）、history 未给出该日 bar 且库内无该日 bar，则用已过 validatedQuote 校验的报价快照补写一行（close=报价价、high/low=当日高低且与 close 一致性过滤、verifiedAtMs=本次校验时刻）；history 后续送达同日数据时以其 onConflictDoUpdate 覆盖为准。盘中报价（所属交易日未收盘）绝不补写，避免盘中价冒充收盘价。52 周计算此前已按同一口径并入当日行情，口径一致。
- **修复二（按交易日历计算）**：updateJudgmentPerformance 重写——窗口日期由 nextTradingDay 按 NYSE 日历逐个推进（tradingDayAfter，自动跳过周末与感恩节等休市日），再按日期精确查已验证 bar；该日 bar 缺失则窗口保持 null 并计入待补数，绝不用「第 N 根可用 bar」错位冒充，也不按日历日加 N 天。返回 {filled, pending, noBasis}。
- **修复三（失败留痕）**：refreshMarket 与 getJudgments 两处调用点不再静默 catch：失败写一条 kind=judgments、status=error 的 refresh_runs 记录（原因 + 下次刷新自动重试），有新回填时写 ok 记录（新填窗口数/待补数）。
- **到期日标注**：getJudgments 新增 ret1dDue/ret5dDue/ret20dDue——窗口未填且其到期交易日晚于最近已收盘交易日时返回到期日（美东 YYYY-MM-DD），判断跟踪页显示「—（MM-DD 到期）」；已到期但缺 bar 时不标注（保持 —，由回填机制处理）。
- **存量回填**：部署后对正式库触发一次 refreshMarket（post_submit_action，force=false；若 10 分钟节流跳过则由当日 05:30 定时全量刷新兜底），补写 2026-11-27 收盘 bar 并回填 10 条存量判断的已到期窗口。验收：2026-11-25 五条判断 ret1d 应为 MU +7.60%、NVDA +0.80%、AMD +4.56%、AVGO +3.82%、GOOG +0.54%（与 11-27 收盘价/基准价验算一致：646.95/601.25、150.49/149.30、424.54/406.03、312.34/300.86、272.44/270.98）；11-27 的五条判断 ret1d 到期日为 2026-11-30（周一），此前保持 null 并标注到期日。

## Rejected approaches
- **Tried**: Stooq CSV API `curl https://stooq.com/q/l/?s=...`
  **Why rejected**: returned a 'page does not exist' HTML page for the quote endpoint; finance_ticker is the supported channel and returned richer structured data.
- **Tried**: direct index symbols ^VIX/^TNX/DX-Y.NYB via finance_ticker
  **Why rejected**: rejected or unmatched in probes (see above); VIX/10Y/DXY/Fear&Greed fall back to web-search distillation with explicit source + as-of labels, or 不可用.

## Long-term data behavior
- **Refresh policy**: page load serves cached rows from ctx.db and refreshes when stale (>15 min during US session awareness, manual 刷新 button always available); scheduled refresh daily ~04:30 Asia/Shanghai runs full market + news/earnings + daily report (weekly report appended on the last US trading day of the week); refresh_runs logs every run's status/failure reason.
- **Growth**: history_daily keeps ≤400 daily bars per symbol; quotes/indicators upsert latest per symbol; alerts deduped by (symbol, rule, US trading date); news capped by dedup + prune to latest 200; reports accumulate (daily/weekly history is a requested feature).
- **Ordering**: watchlist core group first then opportunity then custom; drawdown board sorted by 52-week drawdown desc; news/alerts/reports newest first.
- **Time semantics**: US session math in America/New_York via Intl; all timestamps rendered in Asia/Shanghai (北京时间) with the quote's own as_of shown; prices USD.

## Imagery
Imagery not needed: this is a data-dense monitoring dashboard; all visuals are computed charts (price history, drawdown bars) drawn from real stored series — no photographic subjects in the request.
