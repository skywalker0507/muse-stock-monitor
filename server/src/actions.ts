// 美股投资监控中心 — 服务端 actions。
// 行情：ctx.tool.finance_ticker（个股/ETF 结构化报价 + 日线历史，唯一价格来源）
// 52 周高/低与回撤/均线/RSI：由本标的自身日K（OHLC）在服务端确定性计算，
//   不采用行情源的 week_52 字段（实测 GOOG 会串入 GOOGL 数值），也不使用
//   模型估算。52 周窗口按日历日期截取（as_of 往前 364 天），不再固定取近
//   252 根日K——2025-11-26 至 2026-11-25 实际只有 250 个交易日，固定 252
//   根会多回溯两天，曾把 MU 窗口外的 212.36（2025-11-24）误算为 52 周低
//   （正确值 221.69，2025-12-17）。指数（标普500/纳指100）与 VIX/10Y/DXY/恐惧贪婪：
//   finance_ticker 只能解析到 OANDA 差价合约（数值与真实指数不符），改走
//   定向网页搜索 + 提炼，并强制标注来源与 asOf；指数 change_pct 写入前
//   必须用点位与前收验算，不一致以计算值为准；取不到一律 null 显示不可用。
// 报告会话日期由确定性交易日历决定（盘前 = 运行时刻美东当日；盘后在
//   北京时间 05:30 运行对应美东前一日 16:30，会话日期即该美东日期）；
//   会话日期非交易日时只写一条「休市跳过」记录，绝不生成下一交易日的报告。
// 预警：状态机（alert_state）——只有实际跨越阈值才触发，同日同指标只保留
//   最高等级一条，带冷却期与跌回恢复，重复刷新不产生重复预警。
// 行情证据校验（market-evidence，v8 合入）：报价须代码精确匹配、仅美元、
//   as_of 时效合格才采用并写 observed_at_ms；日线经冲突剔除后写
//   verified_at_ms，指标行记录所依据报价的 quote_observed_at_ms；看板只
//   展示已验证且观测时间一致的报价/指标/日线。投资计划、风险信号与邮件
//   队列在 investment.ts（邮件只入队，发送由主助手经连接器执行）。
// AI（ctx.inference）只用于新闻/财报/指标提炼与日报/周报撰写；报告 AI 失败时
//   降级为确定性事实汇总并写明失败原因，绝不静默为空。

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, gt, gte, inArray, isNotNull } from "drizzle-orm";
import * as schema from "./schema";
import { createInvestmentActions } from "./investment";
import { validatedHistory, validatedQuote } from "./market-evidence";

type Db = ReturnType<Ctx["db"]>;

// ---------- 基础常量与工具 ----------

const DEFAULT_WATCHLIST: { symbol: string; grp: "core" | "opportunity" }[] = [
  { symbol: "GOOG", grp: "core" },
  { symbol: "MSFT", grp: "core" },
  { symbol: "QQQ", grp: "core" },
  { symbol: "QQQM", grp: "core" },
  { symbol: "SPY", grp: "core" },
  { symbol: "VOO", grp: "core" },
  { symbol: "NVDA", grp: "opportunity" },
  { symbol: "AMD", grp: "opportunity" },
  { symbol: "AVGO", grp: "opportunity" },
  { symbol: "AMZN", grp: "opportunity" },
  { symbol: "META", grp: "opportunity" },
  { symbol: "AAPL", grp: "opportunity" },
  { symbol: "MU", grp: "opportunity" },
];

const MARKET_KEYS = ["SPX", "NAS100", "VIX", "TNX10Y", "DXY", "FEAR_GREED"] as const;

function etDate(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function etWeekday(d = new Date()): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
  }).format(d);
}

function daysAgoISO(days: number): string {
  const d = new Date(Date.now() - days * 86400000);
  return d.toISOString().slice(0, 10);
}

function hashStr(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return `h${(h >>> 0).toString(36)}`;
}

const num = (v: number | null | undefined): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

// ---------- NYSE 交易日历（确定性，代码内置） ----------
// 休市日与提前收盘日为 NYSE 官方公布日历（2026 / 2027）；夏令时按美国法定
// 规则计算（3 月第二个周日开始、11 月第一个周日结束），并与 Intl 实际
// 美东偏移交叉校验。交易时段：美东 09:30–16:00，提前收盘日 09:30–13:00。

const NYSE_HOLIDAYS: Record<string, string> = {
  // 2026
  "2026-01-01": "元旦",
  "2026-01-19": "马丁·路德·金纪念日",
  "2026-02-16": "总统日",
  "2026-04-03": "耶稣受难日",
  "2026-05-25": "阵亡将士纪念日",
  "2026-06-19": "六月节",
  "2026-07-03": "独立日（顺延休市）",
  "2026-09-07": "劳动节",
  "2026-11-26": "感恩节",
  "2026-12-25": "圣诞节",
  // 2027
  "2027-01-01": "元旦",
  "2027-01-18": "马丁·路德·金纪念日",
  "2027-02-15": "总统日",
  "2027-03-26": "耶稣受难日",
  "2027-05-31": "阵亡将士纪念日",
  "2027-06-18": "六月节（顺延休市）",
  "2027-07-05": "独立日（顺延休市）",
  "2027-09-06": "劳动节",
  "2027-11-25": "感恩节",
  "2027-12-24": "圣诞节（顺延休市）",
};

// 提前收盘（13:00 ET）
const NYSE_EARLY_CLOSE: Record<string, string> = {
  "2026-07-02": "独立日前夕",
  "2026-11-27": "感恩节次日",
  "2026-12-24": "圣诞前夕",
  "2027-11-26": "感恩节次日",
  "2027-12-23": "圣诞前夕",
};

function nthSunday(year: number, month: number, n: number): number {
  // month: 1-12；返回该月第 n 个周日的日期（日）
  const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  return 1 + ((7 - firstDow) % 7) + (n - 1) * 7;
}

function dstRangeET(year: number): { start: string; end: string } {
  const s = nthSunday(year, 3, 2);
  const e = nthSunday(year, 11, 1);
  return {
    start: `${year}-03-${String(s).padStart(2, "0")}`,
    end: `${year}-11-${String(e).padStart(2, "0")}`,
  };
}

function etOffsetMinutes(d: Date): number {
  // 美东相对 UTC 的偏移分钟数（夏令时 -240，冬令时 -300），由 Intl 实测
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUTC = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
  return Math.round((asUTC - d.getTime()) / 60000);
}

function isTradingDay(dateStr: string): boolean {
  if (NYSE_HOLIDAYS[dateStr]) return false;
  const dow = new Date(`${dateStr}T12:00:00Z`).getUTCDay();
  return dow !== 0 && dow !== 6;
}

function shiftDate(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function prevTradingDay(dateStr: string): string {
  let d = shiftDate(dateStr, -1);
  while (!isTradingDay(d)) d = shiftDate(d, -1);
  return d;
}

function nextTradingDay(dateStr: string): string {
  let d = shiftDate(dateStr, 1);
  while (!isTradingDay(d)) d = shiftDate(d, 1);
  return d;
}

function etClock(d: Date): { date: string; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0) % 24;
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return { date: etDate(d), minutes: h * 60 + m };
}

type MarketStatus = {
  phase: "premarket" | "open" | "afterhours" | "closed";
  phaseLabel: string;
  isTradingDay: boolean;
  todayET: string;
  holidayName: string | null;
  earlyClose: boolean;
  earlyCloseNote: string | null;
  closeTimeET: string;
  isDST: boolean;
  dstLabel: string;
  beijingSession: string;
  lastTradingDay: string;
  lastClosedTradingDay: string;
  nextTradingDay: string;
};

function marketStatusNow(now = new Date()): MarketStatus {
  const { date: today, minutes } = etClock(now);
  const holidayName = NYSE_HOLIDAYS[today] ?? null;
  const earlyNote = NYSE_EARLY_CLOSE[today] ?? null;
  const trading = isTradingDay(today);
  const closeMin = earlyNote ? 13 * 60 : 16 * 60;
  let phase: MarketStatus["phase"] = "closed";
  let phaseLabel = "休市";
  if (trading) {
    if (minutes >= 4 * 60 && minutes < 9 * 60 + 30) {
      phase = "premarket";
      phaseLabel = "盘前";
    } else if (minutes >= 9 * 60 + 30 && minutes < closeMin) {
      phase = "open";
      phaseLabel = "盘中";
    } else if (minutes >= closeMin && minutes < 20 * 60) {
      phase = "afterhours";
      phaseLabel = "盘后";
    }
  }
  if (holidayName) phaseLabel = `休市（${holidayName}）`;
  else if (!trading && phase === "closed") phaseLabel = "休市（周末）";
  const isDST = etOffsetMinutes(now) === -240;
  const lastTd = phase === "open" || phase === "afterhours" || (trading && minutes >= 9 * 60 + 30)
    ? today
    : prevTradingDay(today);
  return {
    phase,
    phaseLabel,
    isTradingDay: trading,
    todayET: today,
    holidayName,
    earlyClose: !!earlyNote,
    earlyCloseNote: earlyNote,
    closeTimeET: earlyNote ? "13:00" : "16:00",
    isDST,
    dstLabel: isDST ? "夏令时（美东 UTC-4）" : "冬令时（美东 UTC-5）",
    beijingSession: isDST
      ? "北京时间 21:30 – 次日 04:00"
      : "北京时间 22:30 – 次日 05:00",
    lastTradingDay: lastTd,
    lastClosedTradingDay: trading && minutes >= closeMin ? today : prevTradingDay(today),
    nextTradingDay: trading && minutes < 9 * 60 + 30 ? today : nextTradingDay(today),
  };
}

// ---------- finance_ticker 封装 ----------

type TickerPoint = {
  date: string | null;
  close: number | null;
  high: number | null;
  low: number | null;
};
type TickerInstrument = {
  name: string;
  symbol: string | null;
  price: number | null;
  change: number | null;
  change_percent: number | null;
  high: number | null;
  low: number | null;
  week_52_high: number | null;
  week_52_low: number | null;
  market_cap: number | null;
  beta: number | null;
  market_status: string | null;
  as_of: string | null;
  url: string | null;
  history?: { points: TickerPoint[] } | null;
};
type TickerContent = {
  resolved: { symbol: string; matched: string };
  instrument: TickerInstrument | null;
  sources: { title: string; url: string }[];
};

async function fetchTicker(
  ctx: Ctx,
  symbol: string,
  opts?: { interval?: "1d"; since?: string; timeout_secs?: number },
): Promise<TickerContent> {
  const fn = ctx.tool.finance_ticker as unknown as (
    s: string,
    o?: unknown,
  ) => Promise<{ content: TickerContent }>;
  const res = await fn(symbol, opts);
  return res.content;
}

type SearchResult = {
  title: string;
  url: string | null;
  source: string | null;
  snippet: string | null;
  published_at: string | null;
};

async function webSearch(ctx: Ctx, query: string): Promise<SearchResult[]> {
  const fn = ctx.tool.web_search as unknown as (
    q: string,
  ) => Promise<{ content: { results: SearchResult[] } }>;
  const res = await fn(query);
  return res.content.results ?? [];
}

// ---------- 初始化（用户给定的标的清单与默认规则，仅在为空时写入一次） ----------

async function ensureSeeded(db: Db) {
  const existing = await db.select({ id: schema.watchlist.id }).from(schema.watchlist).limit(1);
  if (existing.length === 0) {
    await db.insert(schema.watchlist).values(
      DEFAULT_WATCHLIST.map((w) => ({ symbol: w.symbol, grp: w.grp, name: "" })),
    );
  }
  const r = await db.select().from(schema.rules).limit(1);
  if (r.length === 0) {
    await db.insert(schema.rules).values({ id: 1 });
  }
  const mi = await db.select({ key: schema.marketIndicators.key }).from(schema.marketIndicators).limit(1);
  if (mi.length === 0) {
    await db.insert(schema.marketIndicators).values([
      { key: "SPX", label: "标普500指数", source: "" },
      { key: "NAS100", label: "纳斯达克100指数", source: "" },
      { key: "VIX", label: "VIX 恐慌指数", source: "" },
      { key: "TNX10Y", label: "美国10年期国债收益率", source: "" },
      { key: "DXY", label: "美元指数 DXY", source: "" },
      { key: "FEAR_GREED", label: "CNN 恐惧与贪婪指数", source: "" },
    ]);
  }
}

async function logRun(db: Db, kind: string, status: "ok" | "partial" | "error" | "skipped", detail: string, started: Date) {
  const finished = new Date();
  await db.insert(schema.refreshRuns).values({
    kind,
    status,
    detail: detail.slice(0, 500),
    startedAt: started,
    finishedAt: finished,
    durationMs: Math.max(0, finished.getTime() - started.getTime()),
  });
}

// ---------- 系统演进任务池（IMP-005） ----------
// 初始任务池由第一轮自主改进（2026-11-27）建立：IMP-001～005 为本轮实施
// 并部署的改进，IMP-006～012 为已确认的待办。补种按编号 onConflictDoNothing，
// 只补缺失条目，不覆盖后续维护对状态/结果的更新。

const EVOLUTION_SEED: {
  code: string;
  title: string;
  status: string;
  priority: string;
  impact: string;
  evidence: string;
  plan: string;
  acceptance: string;
  result: string;
  discoveredAt: string;
}[] = [
  {
    code: "IMP-001",
    title: "QQQM / VOO 分组错误（被列入「自定义」而非「核心」）",
    status: "已部署",
    priority: "高",
    impact: "报告与行情页把两只核心持仓 ETF 列在「自定义」下，分组口径与用户定义的监控清单不一致，可能误导仓位结构判断。",
    evidence: "第三轮迭代提交后正式库标的一度掉到 11 个，用 addSymbol 加回 QQQM/VOO 时 grp 被写成 custom；addSymbol 此前对所有新标的一律默认 custom。",
    plan: "迁移把 QQQM/VOO 的 grp 改回 core；addSymbol 默认分组改为按用户清单判定（核心清单→core、机会清单→opportunity、其余→custom）。",
    acceptance: "getDashboard 显示 13 个标的齐全，QQQM/VOO 分组为核心；新加核心/机会清单内标的时默认分组正确。",
    result: "已部署：迁移 0005 修正存量分组；addSymbol 已按 DEFAULT_WATCHLIST 判定默认分组。",
    discoveredAt: "2026-11-26",
  },
  {
    code: "IMP-002",
    title: "财报 / PE 提炼数校验（提炼数值不稳定、明显不可信）",
    status: "已部署",
    priority: "高",
    impact: "PE/EPS/营收来自搜索提炼，无校验时错误数值会直接进入报告与详情页（如 GOOG EPS 19.15、NVDA 营收 361.81B），损害全部分析可信度。",
    evidence: "NVDA 的 PE 在连续几次刷新中于 16.68 / 15.98 / 16.0 之间漂移；日报 #2 中 GOOG 最近财报 EPS 19.15、NVDA 营收 361.81B 明显不可信。",
    plan: "确定性校验：①PE/EPS/营收必须带期间标注，缺期间不可用；②PE ≈ 价格/EPS(TTM) 交叉验算，偏差 >15% 不可用，季度 EPS 高于 TTM 推算值不可用；③无财报事件时连续两次变化 >10% 不可用并记数据质量日志；④硬上限 PE 0–500、季度 EPS 绝对值 ≤50 美元、季度营收 ≤市值 25%、TTM 营收 ≤市值。存量值仅在曾通过校验时沿用。",
    acceptance: "报告与详情页的 PE/财报字段均带期间与来源标注，或明确写不可用并附原因；可疑存量值在下次刷新时被重新判定，不直接沿用。",
    result: "已部署：validateFundamentals 在基本面落库前逐项校验，未通过字段置不可用并写入 pe_note / quality_note 与 refresh_runs 数据质量日志（kind=quality）。",
    discoveredAt: "2026-11-26",
  },
  {
    code: "IMP-003",
    title: "资讯刷新超时隔离（单步失败拖垮整段刷新）",
    status: "已部署",
    priority: "高",
    impact: "新闻、财报、市场指标、基本面四步互相拖累，财报步超时会让整段资讯刷新失败，其余三步的更新也随之丢失。",
    evidence: "运行记录 #15、#17 为整段失败，失败点在财报提炼步。",
    plan: "四步改为分步独立执行：每步独立写运行记录；单步失败立即记录失败原因与下次重试时间并继续其余步骤，不在调用内等待重试（调用内 60 秒等待重试曾使单次调用在 120 秒 worker 上限处整体超时）；失败步骤在下一次刷新时优先重试并在记录中标注。",
    acceptance: "触发一次 refreshNews 在 120 秒内返回分步汇总（每步成功/失败、耗时、落库条数）；任一步失败时其余步仍成功落库且记录写明失败步与下次重试时间。",
    result: "已部署：refreshNewsInternal 重构为 runStep 隔离执行（四步并行、失败即记录、下次触发优先重试），汇总记录含每步耗时与落库条数。",
    discoveredAt: "2026-11-26",
  },
  {
    code: "IMP-004",
    title: "GOOG 过期预警文本与当前指标矛盾",
    status: "已部署",
    priority: "中",
    impact: "预警标题内嵌触发时数值，指标变化后标题与指标总表矛盾（如标题 33.7% vs 实际 33.0%），用户无法判断哪个数字可信。",
    evidence: "预警 id 1 标题仍写「GOOG 距52周高点回撤 33.7%」，当时实际回撤已变为 33.0%。",
    plan: "行情刷新末尾加确定性校正：回撤预警标题数值与当前指标偏差 >0.5 个百分点时，自动把标题更新为当前值并在 detail 追加校正说明（保留原数值可追溯）。",
    acceptance: "预警列表中回撤数字与当前指标一致（偏差 ≤0.5 个百分点），或已标注校正说明。",
    result: "已部署：refreshMarketInternal 增加回撤预警数值时效校正环节，下次行情刷新即自动校正存量预警（含 id 1）。",
    discoveredAt: "2026-11-26",
  },
  {
    code: "IMP-005",
    title: "新增「系统演进」模块（本模块）",
    status: "已部署",
    priority: "中",
    impact: "此前系统版本、健康状态、已知问题与改进进度只散落在聊天与记忆中，用户无法在应用内查看维护全貌。",
    evidence: "用户提出长期自主改进计划，要求在 Space 中增加系统演进模块并建立持久化任务池。",
    plan: "新增 evolution_items 表与「系统演进」页：版本、健康状态、已知问题、任务池、已完成改进、变更日志、测试结果、下一阶段计划。",
    acceptance: "「系统演进」页可打开，任务池 12 条与版本信息可见，健康状态来自真实运行数据。",
    result: "已部署：evolution_items 表（迁移 0005）+ getEvolution 接口 + 系统演进页。",
    discoveredAt: "2026-11-27",
  },
  {
    code: "IMP-006",
    title: "DXY 与恐惧贪婪指数不可用",
    status: "待办",
    priority: "中",
    impact: "市场风险面板六项指标中两项长期不可用，宏观风险判断缺一块。",
    evidence: "多次资讯刷新中 DXY / FEAR_GREED 提炼均未取得可信数值，页面显示不可用并记录最后尝试时间。",
    plan: "调研更稳定的公开来源与提炼查询（定向来源站点、双来源交叉），或评估结构化数据源（见 IMP-011）。",
    acceptance: "连续 3 次资讯刷新中至少 2 次取得带来源与日期的 DXY 与恐惧贪婪数值，或明确结论为无可靠免费来源并保持不可用标注。",
    result: "",
    discoveredAt: "2026-11-26",
  },
  {
    code: "IMP-007",
    title: "判断跟踪数据待积累",
    status: "待办",
    priority: "低",
    impact: "判断后 1/5/20 日表现尚无足够样本，无法评估历史判断有效性。",
    evidence: "判断跟踪表自第三轮迭代起积累，11-26 为休市日，无新判断与到期样本。",
    plan: "随交易日自然积累；样本达到 20 条后做一次判断有效性复盘。",
    acceptance: "判断记录 ≥20 条且 1/5/20 日表现完整率 ≥80% 时完成首次复盘。",
    result: "",
    discoveredAt: "2026-11-26",
  },
  {
    code: "IMP-008",
    title: "预警恢复事件待观察",
    status: "待办",
    priority: "低",
    impact: "预警生命周期已实现恢复事件写入，但尚无真实阈值跌回事件验证端到端表现。",
    evidence: "截至第一轮改进，尚无指标从触发等级跌回阈值以内的真实事件（休市日无跨越）。",
    plan: "在后续交易日观察首个真实恢复事件，核对状态标记、恢复记录与报告对比章节是否一致。",
    acceptance: "出现首个真实恢复事件且预警页状态、生命周期字段与报告对比无矛盾。",
    result: "",
    discoveredAt: "2026-11-26",
  },
  {
    code: "IMP-009",
    title: "历史估值分位不可用",
    status: "待办",
    priority: "中",
    impact: "PE 历史分位长期为 null，深度回撤分析中「估值回归」一类只能定性、无法量化。",
    evidence: "公开来源极少直接给出个股 PE 历史分位，提炼一直未取得有依据的数值，按规则写不可用。",
    plan: "调研可行的确定性方案（如用历史价格与历史 EPS 自建分位序列）或可靠来源，评估成本后再决定是否实施。",
    acceptance: "给出可行性结论；若实施，至少核心标的的分位有来源可追溯且通过 IMP-002 同级校验。",
    result: "",
    discoveredAt: "2026-11-26",
  },
  {
    code: "IMP-010",
    title: "持仓未录入",
    status: "待办",
    priority: "中",
    impact: "持仓为空时持仓分类、集中度与持仓回撤预警均无法工作，报告相关章节只能写「无法分类」。",
    evidence: "系统上线至今持仓表为空（设计上只接受用户手动录入，不预置样本持仓）。",
    plan: "等待用户录入真实持仓（数量、成本价、投资周期）；录入后核对分类与预警阈值（长期 25% / 短中期 15%）表现。",
    acceptance: "用户录入持仓后，持仓页盈亏/占比/距高点回撤计算正确，报告持仓分类不再为空。",
    result: "",
    discoveredAt: "2026-11-26",
  },
  {
    code: "IMP-011",
    title: "结构化行情源调研",
    status: "待办",
    priority: "中",
    impact: "指数、VIX、DXY 等依赖搜索提炼，稳定性与时效弱于结构化通道，是多项数据质量问题的共同根源。",
    evidence: "finance_ticker 无法解析真实指数（^GSPC/^NDX 被拒，只能得到 OANDA CFD），指数与风险指标只能走搜索提炼。",
    plan: "调研平台内可用的结构化替代通道与免费结构化数据源，逐项验证数值口径后再决定是否切换（付费源须先征得用户同意）。",
    acceptance: "形成调研结论：每个候选源的口径、延迟、成本与验证结果明确记录，切换与否有依据。",
    result: "",
    discoveredAt: "2026-11-26",
  },
  {
    code: "IMP-012",
    title: "报告去重评估",
    status: "待办",
    priority: "低",
    impact: "日报的确定性章节（指标总表、关注清单等）与 AI 正文可能存在内容重复，拉长报告、降低阅读效率。",
    evidence: "日报 #2 为降级事实汇总版，正文与附录有事实性重复；正常 AI 版的重复程度尚未评估。",
    plan: "积累 3 份正常 AI 日报后抽样评估重复段落，必要时调整生成提示与章节分工。",
    acceptance: "完成抽样评估并记录结论；如需调整，调整后报告无整段重复。",
    result: "",
    discoveredAt: "2026-11-26",
  },
  {
    code: "IMP-013",
    title: "23×5 延长交易适配（待定范围）",
    status: "待办",
    priority: "中",
    impact: "纳斯达克与 NYSE Arca 目标 2026-12-06 上线 23 小时×5 天交易，当前系统无盘后 16:00–20:00 与夜盘实时监控。",
    evidence: "SEC 已于 2026-04-10 批准纳斯达克 23×5 交易（日间 04:00–20:00 ET、夜间 21:00–次日 04:00 ET，每晚停盘 1 小时）；用户决定先不适配，等上线后再看。",
    plan: "适配范围包括交易日历与市场状态（日间/夜间/停盘三态、夜盘跨日会话日期）、盘中检查窗口与夜盘单独预警阈值、报告结构（新增夜盘收盘摘要）及数据源核查（夜盘报价、股指期货代理指数、VIX 夜盘无交易）；2026-12-12 每周改进任务复核上线情况后再定范围。",
    acceptance: "上线情况复核完成且适配范围经用户确认后再开工。",
    result: "",
    discoveredAt: "2026-11-27",
  },
  {
    code: "IMP-014",
    title: "判断跟踪 1/5/20 日表现始终为空",
    status: "已部署",
    priority: "高",
    impact: "judgments 表全部 10 条判断的 ret1d/ret5d/ret20d 在首个交易日收盘后仍为 null，判断有效性跟踪完全失效，且失败被 refreshMarket 的无声 catch 吞掉、无人察觉。",
    evidence: "2026-11-28 实测：MU 日线 history 通道在 11-27 收盘后仍只到 11-25（11-26 感恩节休市），11-27 收盘价 646.95（+7.6008%）只存在于报价快照；refreshSymbol 仅从 history 写日线，导致最近已收盘交易日缺 bar，updateJudgmentPerformance 找不到 judgedDate 之后的 bar。",
    plan: "① refreshSymbol 在报价所属交易日已收盘、history 未给出且库内无该日 bar 时，用已校验报价快照（收盘价/当日高低）补写该日 bar，盘中绝不补写；② updateJudgmentPerformance 改按交易日历（nextTradingDay 逐个推进、跳过休市日）定位第 1/5/20 个交易日并按日期精确查 bar，未到期保持 null 并由 getJudgments 返回到期日供页面标注；③ 更新失败写 kind=judgments 的 error 运行记录、新回填写 ok 记录，不再静默吞异常；④ 部署后触发一次行情刷新回填存量 10 条判断的已到期窗口。",
    acceptance: "2026-11-25 的 5 条判断 ret1d 为 MU +7.60%、NVDA +0.80%、AMD +4.56%、AVGO +3.82%、GOOG +0.54%（误差 ≤0.05 个百分点）；其余功能、标的 13 个与核心分组 6 个不受影响。",
    result: "已部署（v10，2026-11-28）：根因、修复与回填见变更日志 v10；沙箱实测 11-25 五条判断 ret1d 与验收值逐项吻合，正式库由部署后刷新回填。",
    discoveredAt: "2026-11-28",
  },
];

async function ensureEvolution(db: Db) {
  for (const item of EVOLUTION_SEED) {
    await db
      .insert(schema.evolutionItems)
      .values({ ...item, updatedAt: new Date() })
      .onConflictDoNothing();
  }
}

// ---------- 指标计算（确定性） ----------

function sma(values: number[], n: number): number | null {
  if (values.length < n) return null;
  let s = 0;
  for (let i = values.length - n; i < values.length; i++) s += values[i] ?? 0;
  return s / n;
}

function rsi14(closes: number[]): number | null {
  const period = 14;
  if (closes.length < period + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
    if (d >= 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
    avgGain = (avgGain * (period - 1) + Math.max(d, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

function windowHigh(highs: number[], closes: number[], n: number): number | null {
  const len = closes.length;
  if (len === 0) return null;
  let m = -Infinity;
  for (let i = Math.max(0, len - n); i < len; i++) {
    const v = highs[i] ?? closes[i] ?? 0;
    if (v > m) m = v;
  }
  return m === -Infinity ? null : m;
}

function windowLow(lows: number[], closes: number[], n: number): number | null {
  const len = closes.length;
  if (len === 0) return null;
  let m = Infinity;
  for (let i = Math.max(0, len - n); i < len; i++) {
    const v = lows[i] ?? closes[i] ?? 0;
    if (v < m) m = v;
  }
  return m === Infinity ? null : m;
}

// ---------- 交易日历详情（确定性）：任意美东日期的完整日历信息 ----------

type CalendarInfo = {
  date: string;
  isTradingDay: boolean;
  holidayName: string | null;
  earlyClose: boolean;
  earlyCloseNote: string | null;
  isDST: boolean;
  dstLabel: string;
  openET: string;
  closeET: string;
  beijingSession: string;
};

function calendarInfo(dateStr: string): CalendarInfo {
  const year = Number(dateStr.slice(0, 4));
  const range = dstRangeET(year);
  const isDST = dateStr >= range.start && dateStr < range.end;
  const earlyNote = NYSE_EARLY_CLOSE[dateStr] ?? null;
  const closeET = earlyNote ? "13:00" : "16:00";
  // 北京时间 = 美东时间 + (夏令时 12 小时 / 冬令时 13 小时)
  const bjOpen = isDST ? "21:30" : "22:30";
  const bjClose = earlyNote
    ? isDST
      ? "次日 01:00"
      : "次日 02:00"
    : isDST
      ? "次日 04:00"
      : "次日 05:00";
  return {
    date: dateStr,
    isTradingDay: isTradingDay(dateStr),
    holidayName: NYSE_HOLIDAYS[dateStr] ?? null,
    earlyClose: !!earlyNote,
    earlyCloseNote: earlyNote,
    isDST,
    dstLabel: isDST ? "夏令时（美东 UTC-4）" : "冬令时（美东 UTC-5）",
    openET: "09:30",
    closeET,
    beijingSession: `北京时间 ${bjOpen} – ${bjClose}`,
  };
}

// 报价时效（确定性）：由报价 as_of 所属交易日与当前市场阶段决定延迟标注。
// 期货报价不进入个股行情通道，因此这里不会出现「期货指示价」冒充个股报价。
function quoteFreshness(asOf: string | null): { session: string | null; delay: string } {
  if (!asOf) return { session: null, delay: "不可用" };
  const d = new Date(asOf);
  if (Number.isNaN(d.getTime())) return { session: null, delay: "不可用" };
  const session = marketStatusNow(d).lastTradingDay;
  const nowSt = marketStatusNow();
  if (session === nowSt.todayET && nowSt.phase === "open") {
    return { session, delay: "盘中报价（可能延迟约15分钟）" };
  }
  if (session === nowSt.todayET && nowSt.phase === "premarket") {
    return { session, delay: "盘前报价（可能延迟）" };
  }
  return { session, delay: `收盘价（${session}）` };
}

function fmtET(d: Date): string {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

function fmtBJ(d: Date): string {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

function ddTier(dd52: number | null): number {
  if (dd52 == null) return 0;
  if (dd52 >= 30) return 5;
  if (dd52 >= 20) return 4;
  if (dd52 >= 15) return 3;
  if (dd52 >= 10) return 2;
  if (dd52 >= 5) return 1;
  return 0;
}

const TIER_LABELS = ["—", "轻度回调 ≥5%", "开始关注 ≥10%", "重点研究 ≥15%", "深度回调 ≥20%", "重大回撤 ≥30%"];

// ---------- 预警状态机 ----------
// 每个指标一个状态行：prevValue（上次观测值）、firedLevel（已触发最高等级）、
// lastFiredAt（冷却计时）。只有等级实际上升（跨越）才可能触发；冷却期内不
// 重复；指标跌回全部阈值以下（等级回到 0）视为恢复，之后再跨越可重新触发。
// 同一指标同一交易日只保留最高等级一条：插入前删除当日较低等级的同类预警。

const COOLDOWN_MS = {
  fast: 6 * 3600 * 1000, // VIX / 个股异动 / 指数下跌：6 小时
  slow: 24 * 3600 * 1000, // 回撤等级 / 持仓回撤：24 小时
};

async function evalCrossing(
  db: Db,
  key: string,
  value: number | null,
  level: number,
  cooldownMs: number,
): Promise<{ crossed: boolean; prevValue: number | null; prevLevel: number; recovered: boolean }> {
  const rows = await db.select().from(schema.alertState).where(eq(schema.alertState.key, key)).limit(1);
  const st = rows[0];
  const now = new Date();
  if (!st) {
    // 首次观测只建立基线，不触发（避免存量状态在升级后集中误报）
    await db.insert(schema.alertState).values({
      key,
      prevValue: value,
      firedLevel: level,
      lastFiredAt: null,
      updatedAt: now,
    });
    return { crossed: false, prevValue: null, prevLevel: 0, recovered: false };
  }
  let crossed = false;
  let firedLevel = st.firedLevel;
  let lastFiredAt = st.lastFiredAt;
  if (level > st.firedLevel) {
    const cooled = !st.lastFiredAt || now.getTime() - st.lastFiredAt.getTime() >= cooldownMs;
    if (cooled) {
      crossed = true;
      lastFiredAt = now;
    }
    // 无论是否处于冷却期，跨越事实都记入状态，避免冷却结束后无跨越地补发
    firedLevel = level;
  } else if (level < st.firedLevel) {
    // 等级回落（含恢复到 0）：更新已触发等级，允许之后再次跨越触发
    firedLevel = level;
  }
  await db
    .update(schema.alertState)
    .set({ prevValue: value, firedLevel, lastFiredAt, updatedAt: now })
    .where(eq(schema.alertState.key, key));
  return {
    crossed,
    prevValue: st.prevValue,
    prevLevel: st.firedLevel,
    recovered: st.firedLevel > 0 && level === 0,
  };
}

// 当前市场阶段 → 新预警的事件类型：盘前/盘中触发记 intraday，其余记 close
function currentEventType(): "intraday" | "close" {
  const phase = marketStatusNow().phase;
  return phase === "open" || phase === "premarket" ? "intraday" : "close";
}

// 预警生命周期维护：把某状态键下仍为 active 的最新预警的当前值/峰值更新到
// 最新观测（峰值取触发方向上的极值：这里所有受监控指标都是「越大越极端」，
// 指数下跌用跌幅绝对值传入，语义一致）。
async function touchAlertLifecycle(db: Db, stateKey: string, value: number | null) {
  if (value == null) return;
  const rows = await db
    .select()
    .from(schema.alerts)
    .where(eq(schema.alerts.stateKey, stateKey))
    .orderBy(desc(schema.alerts.id))
    .limit(1);
  const a = rows[0];
  if (!a || a.status !== "active" || a.eventType === "recovery") return;
  const peak = a.peakValue == null ? value : Math.max(a.peakValue, value);
  await db
    .update(schema.alerts)
    .set({ currentValue: value, peakValue: peak })
    .where(eq(schema.alerts.id, a.id));
}

// 风险恢复事件：指标跌回全部阈值以下时，把该状态键的 active 预警标记为
// 已恢复，并写入一条 recovery 事件（dedup 按状态键+日期，重复刷新不重复）。
async function handleRecovery(
  db: Db,
  opts: {
    stateKey: string;
    kind: string;
    symbol: string | null;
    label: string;
    currentValue: number | null;
    today: string;
  },
): Promise<boolean> {
  const rows = await db
    .select()
    .from(schema.alerts)
    .where(eq(schema.alerts.stateKey, opts.stateKey))
    .orderBy(desc(schema.alerts.id));
  const active = rows.filter((a) => a.status === "active" && a.eventType !== "recovery");
  for (const a of active) {
    await db.update(schema.alerts).set({ status: "recovered" }).where(eq(schema.alerts.id, a.id));
  }
  const first = rows.find((a) => a.eventType !== "recovery");
  const res = await db
    .insert(schema.alerts)
    .values({
      dedupKey: `recovery:${opts.stateKey}:${opts.today}`,
      symbol: opts.symbol,
      kind: opts.kind,
      level: "info",
      title: `${opts.label} 已恢复至阈值以内`,
      detail: `指标已跌回全部监控阈值以下，风险状态恢复。首次触发：${first?.firstTriggeredAt ? fmtBJ(first.firstTriggeredAt) : "—"}（北京时间）；当前值：${opts.currentValue != null ? opts.currentValue.toFixed(2) : "不可用"}。`,
      eventType: "recovery",
      status: "recovered",
      stateKey: opts.stateKey,
      firstTriggeredAt: first?.firstTriggeredAt ?? null,
      peakValue: first?.peakValue ?? null,
      currentValue: opts.currentValue,
    })
    .onConflictDoNothing()
    .returning({ id: schema.alerts.id });
  return res.length > 0;
}

// 同日同指标只保留最高等级：先删当日较低等级的同类预警，再插入（dedup 兜底）
async function insertAlertMaxLevel(
  db: Db,
  opts: {
    dedupKey: string;
    symbol: string | null;
    kind: string;
    level: "info" | "warn" | "critical";
    title: string;
    detail: string;
    match: (dedupKey: string) => boolean; // 是否属于「同指标同日」这一组
    rank: number; // 本条等级序号（越大越高）
    rankOf: (dedupKey: string) => number;
    stateKey?: string; // 关联 alert_state 状态机键（生命周期维护用）
    value?: number | null; // 触发时的指标值（峰值/当前值起点）
  },
): Promise<boolean> {
  const sameDay = await db
    .select({ id: schema.alerts.id, dedupKey: schema.alerts.dedupKey })
    .from(schema.alerts)
    .where(eq(schema.alerts.kind, opts.kind));
  const stale = sameDay
    .filter((a) => opts.match(a.dedupKey) && opts.rankOf(a.dedupKey) < opts.rank)
    .map((a) => a.id);
  if (stale.length > 0) {
    await db.delete(schema.alerts).where(inArray(schema.alerts.id, stale));
  }
  const now = new Date();
  const res = await db
    .insert(schema.alerts)
    .values({
      dedupKey: opts.dedupKey,
      symbol: opts.symbol,
      kind: opts.kind,
      level: opts.level,
      title: opts.title,
      detail: opts.detail,
      eventType: currentEventType(),
      status: "active",
      stateKey: opts.stateKey ?? null,
      firstTriggeredAt: now,
      peakValue: opts.value ?? null,
      currentValue: opts.value ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: schema.alerts.id });
  return res.length > 0;
}

// ---------- 单标的刷新 ----------

async function refreshSymbol(
  ctx: Ctx,
  db: Db,
  symbol: string,
): Promise<{ ok: boolean; price: number | null; changePct: number | null; dd52: number | null; tier: number; error?: string; warning?: string }> {
  // 报价拉取带一次重试，且必须通过行情证据校验（market-evidence：代码精确
  // 匹配、仅美元、as_of 带时区且不晚于当前时刻）才采用——防止错配报价
  // （如 GOOG 串入 GOOGL）写入正式数据；校验不通过视为本次报价不可用。
  let inst: TickerInstrument | null = null;
  let observedAtMs: number | null = null;
  let lastErr = "";
  for (let attempt = 0; attempt < 2 && !inst; attempt++) {
    try {
      const raw = await fetchTicker(ctx, symbol, { timeout_secs: 12 });
      const quote = validatedQuote(raw, symbol, Date.now());
      if (quote) {
        observedAtMs = quote.observedAt;
        inst = {
          name: quote.name ?? symbol,
          symbol,
          price: quote.price,
          change: quote.change ?? null,
          change_percent: quote.change_percent ?? null,
          high: quote.high ?? null,
          low: quote.low ?? null,
          week_52_high: null,
          week_52_low: null,
          market_cap: quote.market_cap ?? null,
          beta: quote.beta ?? null,
          market_status: quote.market_status ?? null,
          as_of: new Date(quote.observedAt).toISOString(),
          url: quote.url ?? null,
        };
      } else {
        lastErr = raw.instrument ? "报价未通过标的、币种或时间校验" : "行情源未匹配到该代码";
      }
    } catch (e) {
      lastErr = e instanceof Error ? e.message.slice(0, 100) : "行情请求失败";
    }
  }
  if (!inst || inst.price == null || observedAtMs == null) {
    return { ok: false, price: null, changePct: null, dd52: null, tier: 0, error: lastErr || "行情不可用" };
  }
  // 日线同样走证据校验：只接受不晚于最近已收盘交易日的交易日数据，同日
  // 冲突版本整日剔除；校验失败时保留库内已有日线并记 warning，不阻塞报价。
  const historyAttempt = Date.now();
  let history: ReturnType<typeof validatedHistory> = null;
  try {
    const rawHist = await fetchTicker(ctx, symbol, { interval: "1d", since: daysAgoISO(430), timeout_secs: 20 });
    history = validatedHistory(rawHist, symbol, marketStatusNow(new Date(historyAttempt)).lastClosedTradingDay, isTradingDay);
  } catch {
    history = null;
  }
  const points = history?.points ?? [];
  let warning: string | undefined;
  if (points.length > 0) {
    for (const p of points) {
      await db
        .insert(schema.dailyBars)
        .values({ symbol, date: p.date, close: p.close, high: p.high, low: p.low, verifiedAtMs: historyAttempt })
        .onConflictDoUpdate({
          target: [schema.dailyBars.symbol, schema.dailyBars.date],
          set: { close: p.close, high: p.high, low: p.low, verifiedAtMs: historyAttempt },
        });
    }
    // 只保留最近 400 个交易日
    const cutoff = points[Math.max(0, points.length - 400)]?.date;
    if (cutoff) {
      const all = await db
        .select({ id: schema.dailyBars.id, date: schema.dailyBars.date })
        .from(schema.dailyBars)
        .where(eq(schema.dailyBars.symbol, symbol));
      const staleIds = all.filter((b) => b.date < cutoff).map((b) => b.id);
      if (staleIds.length > 0) {
        await db.delete(schema.dailyBars).where(inArray(schema.dailyBars.id, staleIds));
      }
    }
  } else {
    warning = "日线缺失或未通过校验";
  }

  // 最新已收盘交易日的收盘 bar 补写（IMP-014）：日线 history 通道滞后一个
  // 交易日（实测 2026-11-27 收盘后 history 仍只到 11-25，11-26 为感恩节
  // 休市），仅靠 history 写入会让最近一个已收盘交易日缺 bar，判断跟踪的
  // 1/5/20 日表现因此永远算不出来（IMP-014 根因）。报价快照本身即其所属
  // 交易日的收盘证据（价格=收盘价、high/low=当日高低，已过 validatedQuote
  // 校验），且下方 52 周计算早已按同一口径并入当日行情。故当报价所属
  // 交易日已收盘（<= 最近已收盘交易日）、history 尚未给出该日 bar 且库内
  // 也没有时，用报价快照补写一行；history 后续送达同日数据时，上方循环
  // 的 onConflictDoUpdate 以 history 为准覆盖。盘中报价（所属交易日尚未
  // 收盘）绝不补写，避免把盘中价当成收盘价。
  const lastClosedDay = marketStatusNow(new Date(historyAttempt)).lastClosedTradingDay;
  const quoteSession = marketStatusNow(new Date(observedAtMs)).lastTradingDay;
  let sessionBarFilled = false;
  if (quoteSession <= lastClosedDay && !points.some((p) => p.date === quoteSession)) {
    const existingBar = await db
      .select({ id: schema.dailyBars.id })
      .from(schema.dailyBars)
      .where(and(eq(schema.dailyBars.symbol, symbol), eq(schema.dailyBars.date, quoteSession)))
      .limit(1);
    if (existingBar.length === 0 && inst.price != null) {
      await db.insert(schema.dailyBars).values({
        symbol,
        date: quoteSession,
        close: inst.price,
        high: inst.high != null && inst.high >= inst.price ? inst.high : null,
        low: inst.low != null && inst.low <= inst.price ? inst.low : null,
        verifiedAtMs: historyAttempt,
      });
      sessionBarFilled = true;
    }
  }
  if (sessionBarFilled && warning) {
    warning = "日线 history 缺失，最新交易日已用收盘报价补齐";
  }

  // 指标一律以数据库中已验证的日线为准（与刚写入的口径一致，含历史积累）
  const bars = await db
    .select()
    .from(schema.dailyBars)
    .where(and(eq(schema.dailyBars.symbol, symbol), isNotNull(schema.dailyBars.verifiedAtMs)))
    .orderBy(asc(schema.dailyBars.date));
  const closes = bars.map((b) => b.close);
  const highs = bars.map((b) => b.high ?? b.close);
  const price = inst.price;

  // 当日高/低所属的交易日：报价快照时间落在休市日或盘前时，归属最近交易日
  let quoteDate = etDate();
  if (inst.as_of) {
    const asOfDate = new Date(inst.as_of);
    if (!Number.isNaN(asOfDate.getTime())) {
      const st = marketStatusNow(asOfDate);
      quoteDate = st.lastTradingDay;
    }
  }
  // 52 周高/低：窗口按日历日期截取——as_of（报价所属交易日）往前 364 天，
  // 只计 date ∈ [as_of-364天, as_of] 的日K极值（高用 high、低用 low），并入
  // 当日行情的高/低（日K通常滞后一个交易日）。记录极值所在日期以便核查。
  // 不再固定取近 252 根日K：交易日数量逐年不同（2025-11-26 至 2026-11-25
  // 只有 250 个），固定根数会把窗口外的旧极值误算进来（MU 212.36 教训）。
  const winStart = shiftDate(quoteDate, -364);
  const win = bars.filter((b) => b.date >= winStart && b.date <= quoteDate);
  let h52: number | null = null;
  let h52Date: string | null = null;
  let l52: number | null = null;
  let l52Date: string | null = null;
  for (const b of win) {
    const hv = b.high ?? b.close;
    if (h52 == null || hv > h52) {
      h52 = hv;
      h52Date = b.date;
    }
    const lv = b.low ?? b.close;
    if (l52 == null || lv < l52) {
      l52 = lv;
      l52Date = b.date;
    }
  }
  if (num(inst.high) != null && (h52 == null || (inst.high as number) > h52)) {
    h52 = inst.high;
    h52Date = quoteDate;
  }
  if (num(inst.low) != null && (l52 == null || (inst.low as number) < l52)) {
    l52 = inst.low;
    l52Date = quoteDate;
  }

  await db
    .insert(schema.quotes)
    .values({
      symbol,
      name: inst.name ?? symbol,
      price: num(inst.price),
      change: num(inst.change),
      changePct: num(inst.change_percent),
      dayHigh: num(inst.high),
      dayLow: num(inst.low),
      week52High: h52,
      week52Low: l52,
      week52HighDate: h52Date,
      week52LowDate: l52Date,
      marketCap: num(inst.market_cap),
      beta: num(inst.beta),
      marketStatus: inst.market_status,
      asOf: inst.as_of,
      observedAtMs,
      sourceUrl: inst.url,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: schema.quotes.symbol,
      set: {
        name: inst.name ?? symbol,
        price: num(inst.price),
        change: num(inst.change),
        changePct: num(inst.change_percent),
        dayHigh: num(inst.high),
        dayLow: num(inst.low),
        week52High: h52,
        week52Low: l52,
        week52HighDate: h52Date,
        week52LowDate: l52Date,
        marketCap: num(inst.market_cap),
        beta: num(inst.beta),
        marketStatus: inst.market_status,
        asOf: inst.as_of,
        observedAtMs,
        sourceUrl: inst.url,
        updatedAt: new Date(),
      },
    });

  if (inst.name) {
    await db.update(schema.watchlist).set({ name: inst.name }).where(eq(schema.watchlist.symbol, symbol));
  }

  const dd = (h: number | null) => (h && h > 0 ? Math.max(0, ((h - price) / h) * 100) : null);
  const dd52v = dd(h52);
  const tier = ddTier(dd52v);
  const ma20v = sma(closes, 20);
  const ma50v = sma(closes, 50);
  const ma200v = sma(closes, 200);
  const lows = bars.map((b) => b.low ?? b.close);
  // 参考支撑/压力位（确定性，非预测）：支撑 = 现价下方最近的参考位
  // （MA20/50/200、近 60 日低点、52 周低点中小于现价的最大者）；压力 =
  // 现价上方最近的参考位（MA20/50/200、近 60 日高点、52 周高点中大于
  // 现价的最小者）。无候选时为 null（不可用）。
  const low60 = windowLow(lows, closes, 60);
  const high60 = windowHigh(highs, closes, 60);
  const below = [ma20v, ma50v, ma200v, low60, l52].filter(
    (v): v is number => v != null && v < price,
  );
  const above = [ma20v, ma50v, ma200v, high60, h52].filter(
    (v): v is number => v != null && v > price,
  );
  const indValues = {
    dd52: dd52v,
    dd252: dd(windowHigh(highs, closes, 252)),
    dd20: dd(windowHigh(highs, closes, 20)),
    dd60: dd(windowHigh(highs, closes, 60)),
    ma20: ma20v,
    ma50: ma50v,
    ma200: ma200v,
    rsi14: rsi14(closes),
    support: below.length > 0 ? Math.max(...below) : null,
    resistance: above.length > 0 ? Math.min(...above) : null,
    quoteObservedAtMs: observedAtMs,
    tier,
    updatedAt: new Date(),
  };
  await db
    .insert(schema.indicators)
    .values({ symbol, ...indValues })
    .onConflictDoUpdate({ target: schema.indicators.symbol, set: indValues });

  return { ok: true, price, changePct: num(inst.change_percent), dd52: dd52v, tier, warning };
}

// ---------- 判断跟踪绩效（确定性，IMP-014 重写） ----------
// 对每条未完全到期的判断，按交易日历取 judgedDate 之后第 1/5/20 个交易日
// 的收盘价，相对依据价格计算涨跌幅。窗口日期一律由 nextTradingDay 按
// NYSE 日历逐个推进（自动跳过周末与休市日，如感恩节），再按日期精确查
// 已验证日线 bar——绝不按日历日加 N 天，也不用「第 N 根可用 bar」冒充：
// 该交易日的 bar 缺失时窗口保持 null 并计入待补数，宁可空缺不错位。
// 未到期的窗口保持 null，到期日由 tradingDayAfter 计算供页面标注。
// 返回本次新填窗口数 / 仍待补窗口数 / 无依据价跳过数，供调用方写运行
// 记录；调用方对异常必须写 error 运行记录，不得静默跳过（旧实现的问题
// 之一正是 refreshMarket 里的 catch 把失败无声吞掉）。
function tradingDayAfter(dateStr: string, n: number): string {
  let d = dateStr;
  for (let i = 0; i < n; i++) d = nextTradingDay(d);
  return d;
}

async function updateJudgmentPerformance(
  db: Db,
): Promise<{ filled: number; pending: number; noBasis: number }> {
  const rows = await db.select().from(schema.judgments);
  let filled = 0;
  let pending = 0;
  let noBasis = 0;
  for (const j of rows) {
    if (j.ret1d != null && j.ret5d != null && j.ret20d != null) continue;
    if (j.basisPrice == null || j.basisPrice <= 0) {
      noBasis++;
      continue;
    }
    const basis = j.basisPrice;
    const bars = await db
      .select({ date: schema.dailyBars.date, close: schema.dailyBars.close })
      .from(schema.dailyBars)
      .where(and(eq(schema.dailyBars.symbol, j.symbol), isNotNull(schema.dailyBars.verifiedAtMs)))
      .orderBy(asc(schema.dailyBars.date));
    const closeByDate = new Map(bars.map((b) => [b.date, b.close]));
    const win = (cur: number | null, n: 1 | 5 | 20): number | null => {
      if (cur != null) return cur;
      const close = closeByDate.get(tradingDayAfter(j.judgedDate, n));
      if (close == null) {
        pending++;
        return null;
      }
      filled++;
      return ((close - basis) / basis) * 100;
    };
    const ret1d = win(j.ret1d, 1);
    const ret5d = win(j.ret5d, 5);
    const ret20d = win(j.ret20d, 20);
    if (ret1d !== j.ret1d || ret5d !== j.ret5d || ret20d !== j.ret20d) {
      await db
        .update(schema.judgments)
        .set({ ret1d, ret5d, ret20d })
        .where(eq(schema.judgments.id, j.id));
    }
  }
  return { filled, pending, noBasis };
}

// ---------- 行情刷新（含规则评估与预警去重） ----------

async function refreshMarketInternal(ctx: Ctx, force: boolean) {
  const db = ctx.db<typeof schema>();
  await ensureSeeded(db);
  const started = new Date();

  if (!force) {
    const last = await db
      .select()
      .from(schema.refreshRuns)
      .where(eq(schema.refreshRuns.kind, "market"))
      .orderBy(desc(schema.refreshRuns.id))
      .limit(1);
    const lastRun = last[0];
    if (lastRun && lastRun.status === "ok" && Date.now() - lastRun.finishedAt.getTime() < 10 * 60 * 1000) {
      return { updated: 0, failed: [] as string[], warnings: [] as string[], skipped: true, newAlerts: 0 };
    }
  }

  const watch = await db.select().from(schema.watchlist).orderBy(asc(schema.watchlist.id));
  const rulesRows = await db.select().from(schema.rules).limit(1);
  const rules = rulesRows[0] ?? { movePct: 5, indexDropPct: 2, vixLevels: "20,25,30,40", ddWatchPct: 10 };
  const today = etDate();
  const failed: string[] = [];
  const failReasons: string[] = [];
  const warnings: string[] = [];
  let updated = 0;
  let newAlerts = 0;

  const results = await Promise.all(
    watch.map(async (w) => {
      try {
        const r = await refreshSymbol(ctx, db, w.symbol);
        if (!r.ok) {
          failed.push(w.symbol);
          if (r.error) failReasons.push(`${w.symbol}：${r.error}`);
        } else if (r.warning) {
          warnings.push(`${w.symbol}：${r.warning}`);
        }
        return { symbol: w.symbol, ...r };
      } catch (e) {
        failed.push(w.symbol);
        failReasons.push(`${w.symbol}：${e instanceof Error ? e.message.slice(0, 80) : "未知错误"}`);
        return { symbol: w.symbol, ok: false, price: null, changePct: null, dd52: null, tier: 0 };
      }
    }),
  );
  updated = results.filter((r) => r.ok).length;

  // 规则评估（状态机：只有实际跨越阈值才触发，同日同指标只留最高等级一条）
  for (const r of results) {
    if (!r.ok) continue;
    // 个股异动：等级 1 = 达到阈值，2 = 达到阈值的 1.6 倍（严重）
    if (r.changePct != null) {
      const mag = Math.abs(r.changePct);
      const lvl = mag >= rules.movePct * 1.6 ? 2 : mag >= rules.movePct ? 1 : 0;
      const ev = await evalCrossing(db, `move:${r.symbol}`, r.changePct, lvl, COOLDOWN_MS.fast);
      if (ev.crossed && lvl > 0) {
        const inserted = await insertAlertMaxLevel(db, {
          dedupKey: `move:${r.symbol}:${today}:${lvl}`,
          symbol: r.symbol,
          kind: "move",
          level: lvl >= 2 ? "critical" : "warn",
          title: `${r.symbol} 当日${r.changePct >= 0 ? "上涨" : "下跌"} ${mag.toFixed(2)}%`,
          detail: `由 ${ev.prevValue != null ? `${ev.prevValue >= 0 ? "+" : ""}${ev.prevValue.toFixed(2)}%` : "—"} 跨越监控阈值 ±${rules.movePct}%（状态机确认实际跨越；6 小时冷却期内不重复）。`,
          match: (k) => k.startsWith(`move:${r.symbol}:${today}:`),
          rank: lvl,
          rankOf: (k) => Number(k.split(":").pop() ?? 0) || 0,
          stateKey: `move:${r.symbol}`,
          value: mag,
        });
        if (inserted) newAlerts++;
      }
      await touchAlertLifecycle(db, `move:${r.symbol}`, mag);
      if (ev.recovered) {
        const rec = await handleRecovery(db, {
          stateKey: `move:${r.symbol}`,
          kind: "move",
          symbol: r.symbol,
          label: `${r.symbol} 单日涨跌幅`,
          currentValue: r.changePct,
          today,
        });
        if (rec) newAlerts++;
      }
    }
    // 回撤等级：等级即回撤分级 tier（0–5），跨越到更高一级才触发，24 小时冷却
    if (r.dd52 != null) {
      const ev = await evalCrossing(db, `dd:${r.symbol}`, r.dd52, r.tier, COOLDOWN_MS.slow);
      if (ev.crossed && r.tier > 0 && r.dd52 >= rules.ddWatchPct) {
        const inserted = await insertAlertMaxLevel(db, {
          dedupKey: `dd:${r.symbol}:${today}:${r.tier}`,
          symbol: r.symbol,
          kind: "drawdown",
          level: r.tier >= 4 ? "critical" : r.tier >= 3 ? "warn" : "info",
          title: `${r.symbol} 距52周高点回撤 ${r.dd52.toFixed(1)}%`,
          detail: `回撤等级升至：${TIER_LABELS[r.tier] ?? ""}（此前 ${ev.prevValue != null ? `${ev.prevValue.toFixed(1)}%` : "—"}）。回撤不等于买入机会，需区分下跌原因后再研究。`,
          match: (k) => k.startsWith(`dd:${r.symbol}:${today}:`),
          rank: r.tier,
          rankOf: (k) => Number(k.split(":").pop() ?? 0) || 0,
          stateKey: `dd:${r.symbol}`,
          value: r.dd52,
        });
        if (inserted) newAlerts++;
      }
      await touchAlertLifecycle(db, `dd:${r.symbol}`, r.dd52);
      if (ev.recovered) {
        const rec = await handleRecovery(db, {
          stateKey: `dd:${r.symbol}`,
          kind: "drawdown",
          symbol: r.symbol,
          label: `${r.symbol} 距52周高回撤`,
          currentValue: r.dd52,
          today,
        });
        if (rec) newAlerts++;
      }
    }
  }

  // 持仓：更新期间最高价 + 从高点回撤预警（跨越触发，24 小时冷却）
  const posRows = await db.select().from(schema.positions);
  const quoteRows = await db.select().from(schema.quotes);
  const quoteMap = new Map(quoteRows.map((q) => [q.symbol, q]));
  for (const p of posRows) {
    const q = quoteMap.get(p.symbol);
    if (!q || q.price == null) continue;
    const newPeak = Math.max(p.peakPrice ?? 0, q.price, q.dayHigh ?? 0);
    if (newPeak !== (p.peakPrice ?? 0)) {
      await db.update(schema.positions).set({ peakPrice: newPeak }).where(eq(schema.positions.id, p.id));
    }
    if (newPeak > 0) {
      const ddPeak = ((newPeak - q.price) / newPeak) * 100;
      const threshold = p.horizon === "long" ? 25 : 15;
      const lvl = ddPeak >= threshold ? 1 : 0;
      const ev = await evalCrossing(db, `pos:${p.id}`, ddPeak, lvl, COOLDOWN_MS.slow);
      if (ev.crossed) {
        const nowP = new Date();
        const res = await db
          .insert(schema.alerts)
          .values({
            dedupKey: `pos:${p.id}:${today}:${threshold}`,
            symbol: p.symbol,
            kind: "position",
            level: "warn",
            title: `${p.symbol} 持仓自期间最高价回撤 ${ddPeak.toFixed(1)}%`,
            detail: `${p.horizon === "long" ? "长期核心持仓" : "短中期持仓"}阈值 ${threshold}%，由 ${ev.prevValue != null ? `${ev.prevValue.toFixed(1)}%` : "—"} 跨越触发，建议重新评估投资逻辑而非机械卖出。`,
            eventType: currentEventType(),
            status: "active",
            stateKey: `pos:${p.id}`,
            firstTriggeredAt: nowP,
            peakValue: ddPeak,
            currentValue: ddPeak,
          })
          .onConflictDoNothing()
          .returning({ id: schema.alerts.id });
        if (res.length > 0) newAlerts++;
      }
      await touchAlertLifecycle(db, `pos:${p.id}`, ddPeak);
      if (ev.recovered) {
        const rec = await handleRecovery(db, {
          stateKey: `pos:${p.id}`,
          kind: "position",
          symbol: p.symbol,
          label: `${p.symbol} 持仓自高点回撤`,
          currentValue: ddPeak,
          today,
        });
        if (rec) newAlerts++;
      }
    }
  }

  // 判断跟踪：用最新日线按交易日历补算各判断的 1/5/20 日表现（IMP-014）。
  // 失败必须留痕：写一条 kind=judgments 的 error 运行记录说明原因，已到期
  // 窗口暂保持空值、下次刷新自动重试，绝不静默跳过（旧实现的无声 catch
  // 正是 IMP-014 长期无人察觉的原因之一）；有新回填时也写一条 ok 记录。
  try {
    const jr = await updateJudgmentPerformance(db);
    if (jr.filled > 0) {
      await logRun(
        db,
        "judgments",
        "ok",
        `判断跟踪表现回填：新填 ${jr.filled} 个到期窗口${jr.pending > 0 ? `；仍有 ${jr.pending} 个窗口未到期或缺当日日线` : ""}${jr.noBasis > 0 ? `；${jr.noBasis} 条判断无依据价跳过` : ""}`,
        new Date(),
      );
    }
  } catch (e) {
    await logRun(
      db,
      "judgments",
      "error",
      `判断跟踪表现更新失败：${e instanceof Error ? e.message.slice(0, 200) : "未知错误"}；已到期窗口暂保持空值，下次行情刷新自动重试`,
      new Date(),
    ).catch(() => {});
  }

  // 回撤预警数值时效校正（IMP-004）：回撤预警标题内嵌触发时的回撤值，指标
  // 变化后标题会与指标总表矛盾（如 GOOG 标题 33.7% vs 实际 33.0%）。规则：
  // 标题中的回撤值与当前指标偏差超过 0.5 个百分点时，把标题数值更新为
  // 当前值，并在 detail 追加一次校正说明（原文保留在说明中可追溯）。
  try {
    const indNow = await db.select().from(schema.indicators);
    const indMapNow = new Map(indNow.map((i) => [i.symbol, i]));
    const ddAlerts = await db
      .select()
      .from(schema.alerts)
      .where(eq(schema.alerts.kind, "drawdown"));
    for (const a of ddAlerts) {
      if (!a.symbol) continue;
      const cur = indMapNow.get(a.symbol)?.dd52;
      if (cur == null) continue;
      const m = /回撤\s*([\d.]+)%/.exec(a.title);
      if (!m || m[1] == null) continue;
      const stated = Number(m[1]);
      if (!Number.isFinite(stated) || Math.abs(stated - cur) <= 0.5) continue;
      const newTitle = a.title.replace(/回撤\s*[\d.]+%/, `回撤 ${cur.toFixed(1)}%`);
      const note = `（数值校正：标题原记回撤 ${stated.toFixed(1)}%，与当前指标 ${cur.toFixed(1)}% 偏差超过 0.5 个百分点，已按当前指标更新；原触发时点数值以本说明为准。）`;
      const newDetail = a.detail.includes("数值校正：")
        ? a.detail.replace(/（数值校正：[^）]*）/, note)
        : `${a.detail}${note}`;
      await db
        .update(schema.alerts)
        .set({ title: newTitle, detail: newDetail, currentValue: cur })
        .where(eq(schema.alerts.id, a.id));
    }
  } catch {
    // 校正失败不阻塞行情刷新主流程
  }

  const status = failed.length >= watch.length && watch.length > 0 ? "error" : warnings.length > 0 ? "partial" : "ok";
  await logRun(
    db,
    "market",
    status,
    `更新 ${updated}/${watch.length} 个标的${failed.length ? `；失败：${failReasons.join("；") || failed.join(",")}` : ""}${warnings.length ? `；待核对：${warnings.join("；")}` : ""}；新增预警 ${newAlerts} 条`,
    started,
  );
  ctx.invalidateQueries();
  return { updated, failed, warnings, skipped: false, newAlerts };
}

// 指数下跌预警评估（指数值由资讯刷新从公开来源提炼后调用）
async function evalIndexAlerts(db: Db, indexChange: Record<string, number | null>, today: string): Promise<number> {
  const rulesRows = await db.select().from(schema.rules).limit(1);
  const rules = rulesRows[0] ?? { movePct: 5, indexDropPct: 2, vixLevels: "20,25,30,40", ddWatchPct: 10 };
  let n = 0;
  for (const key of ["SPX", "NAS100"] as const) {
    const chg = indexChange[key];
    if (chg == null) continue;
    const lvl = chg <= -rules.indexDropPct * 1.5 ? 2 : chg <= -rules.indexDropPct ? 1 : 0;
    const ev = await evalCrossing(db, `idx:${key}`, chg, lvl, COOLDOWN_MS.fast);
    if (ev.crossed && lvl > 0) {
      const label = key === "SPX" ? "标普500指数" : "纳斯达克100指数";
      const inserted = await insertAlertMaxLevel(db, {
        dedupKey: `index:${key}:${today}:${lvl}`,
        symbol: null,
        kind: "index_drop",
        level: lvl >= 2 ? "critical" : "warn",
        title: `${label} 当日下跌 ${Math.abs(chg).toFixed(2)}%`,
        detail: `由 ${ev.prevValue != null ? `${ev.prevValue >= 0 ? "+" : ""}${ev.prevValue.toFixed(2)}%` : "—"} 跨越监控阈值 -${rules.indexDropPct}%（指数收盘口径，来源见市场指标标注）。`,
        match: (k) => k.startsWith(`index:${key}:${today}:`),
        rank: lvl,
        rankOf: (k) => Number(k.split(":").pop() ?? 0) || 0,
        stateKey: `idx:${key}`,
        value: Math.abs(chg),
      });
      if (inserted) n++;
    }
    await touchAlertLifecycle(db, `idx:${key}`, Math.abs(chg));
    if (ev.recovered) {
      const rec = await handleRecovery(db, {
        stateKey: `idx:${key}`,
        kind: "index_drop",
        symbol: null,
        label: key === "SPX" ? "标普500指数单日跌幅" : "纳斯达克100指数单日跌幅",
        currentValue: chg,
        today,
      });
      if (rec) n++;
    }
  }
  return n;
}

// ---------- 新闻 / 财报 / 风险指标（搜索提炼） ----------

const newsDistillSchema = z.object({
  items: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      source: z.string(),
      published_at: z.string().nullable(),
      symbols: z.array(z.string()),
    }),
  ),
});

const earningsDistillSchema = z.object({
  items: z.array(
    z.object({
      symbol: z.string(),
      report_date: z.string(),
      timing: z.string().nullable(),
      eps_est: z.string().nullable(),
      source: z.string().nullable(),
    }),
  ),
});

const indicatorDistillSchema = z.object({
  spx: z.object({
    value: z.number().nullable(),
    change_pct: z.number().nullable(),
    prev_close: z.number().nullable(),
    point_change: z.number().nullable(),
    as_of: z.string().nullable(),
  }),
  nas100: z.object({
    value: z.number().nullable(),
    change_pct: z.number().nullable(),
    prev_close: z.number().nullable(),
    point_change: z.number().nullable(),
    as_of: z.string().nullable(),
  }),
  vix: z.object({ value: z.number().nullable(), as_of: z.string().nullable() }),
  tnx10y: z.object({ value: z.number().nullable(), as_of: z.string().nullable() }),
  dxy: z.object({ value: z.number().nullable(), as_of: z.string().nullable() }),
  fear_greed: z.object({
    value: z.number().nullable(),
    label: z.string().nullable(),
    as_of: z.string().nullable(),
  }),
});

// 基本面与估值提炼：只接受搜索结果中有明确数字/原文依据的字段，否则 null。
// pe_period / eps_period / revenue_period 为期间标注（IMP-002 校验的输入）：
// 缺期间的数值在落库校验时一律判不可用，提炼阶段只负责如实标注。
const fundamentalsDistillSchema = z.object({
  items: z.array(
    z.object({
      symbol: z.string(),
      pe: z.number().nullable(),
      pe_period: z.string().nullable(),
      forward_pe: z.number().nullable(),
      pe_percentile: z.number().nullable(),
      revenue: z.string().nullable(),
      revenue_period: z.string().nullable(),
      net_income: z.string().nullable(),
      eps: z.string().nullable(),
      eps_period: z.string().nullable(),
      guidance: z.string().nullable(),
      estimate_change: z.string().nullable(),
      source: z.string().nullable(),
    }),
  ),
});

type FundamentalsItem = z.infer<typeof fundamentalsDistillSchema>["items"][number];

// ---------- 资讯刷新辅助：搜索容错 / 财报数值校验 ----------

// 单个搜索失败不拖垮整段刷新：返回空结果，由对应步骤按无数据处理
async function safeSearch(ctx: Ctx, query: string): Promise<SearchResult[]> {
  try {
    return await webSearch(ctx, query);
  } catch {
    return [];
  }
}

// 失败步骤的下次重试时间标签：手动触发资讯刷新可随时重试；否则为下一次
// 盘后定时全量刷新（每日北京时间 05:30，space.json managedCronJobs）。
function nextNewsRetryLabel(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const y = get("year");
  const mo = get("month");
  const d = get("day");
  const h = get("hour");
  const mi = get("minute");
  const passed = h > 5 || (h === 5 && mi >= 30);
  const dateStr = new Date(Date.UTC(y, mo - 1, d + (passed ? 1 : 0))).toISOString().slice(0, 10);
  return `${dateStr} 05:30（北京时间，盘后定时全量刷新）；或在此之前手动触发资讯刷新时立即优先重试`;
}

// 从 "$2.88" / "2.88" / "-$0.15" 等原文字符串解析 EPS 数值；解析不出为 null
function parseEpsNumber(s: string | null): number | null {
  if (!s) return null;
  const m = /(-?)\s*\$?\s*([\d,]+(?:\.\d+)?)/.exec(s);
  if (!m || m[2] == null) return null;
  const v = Number(m[2].replace(/,/g, ""));
  if (!Number.isFinite(v)) return null;
  return (m[1] === "-" ? -1 : 1) * v;
}

// 从 "$57.01B" / "$950M" / "$1.2T" 解析营收（单位：十亿美元）；无单位后缀为 null
function parseRevenueBillions(s: string | null): number | null {
  if (!s) return null;
  const m = /([\d,]+(?:\.\d+)?)\s*([BMT])/i.exec(s);
  if (!m || m[1] == null || m[2] == null) return null;
  const v = Number(m[1].replace(/,/g, ""));
  if (!Number.isFinite(v)) return null;
  const u = m[2].toUpperCase();
  return u === "T" ? v * 1000 : u === "M" ? v / 1000 : v;
}

const isQuarterPeriod = (p: string | null): boolean => !!p && /季度|quarter|\bQ[1-4]\b/i.test(p);
const isTtmPeriod = (p: string | null): boolean => !!p && /ttm|trailing|过去十二个月|近十二个月/i.test(p);
const isAnnualPeriod = (p: string | null): boolean => !!p && /年度|annual|fiscal year|全年/i.test(p);

// ---------- 财报/PE 确定性校验（IMP-002） ----------
// 提炼数值落库前逐项校验，宁可写不可用、不可错：
// ① PE / EPS / 营收必须带期间标注（pe_period / eps_period / revenue_period），
//    缺期间一律不可用；
// ② 交叉验算 PE ≈ 价格 / EPS(TTM)，偏差 >15% 不可用；季度 EPS 高于
//    TTM EPS（由价格/PE 推算）同样不合常理，不可用；
// ③ 同一数值连续两次刷新变化 >10% 且期间无财报事件 → 不可用并记数据
//    质量日志（refresh_runs kind=quality + 本行 quality_note）；
// ④ 合理区间硬上限：PE 0–500、季度 EPS 绝对值 ≤50 美元、季度营收不
//    超过市值的 25%、TTM 营收不超过市值，超限不可用。
// 存量值只在「曾通过本校验」（pe_period / eps_period 非空）时才允许沿用，
// 旧口径存量（如 GOOG EPS 19.15、NVDA 营收 361.81B）不直接沿用，下次
// 刷新按本规则重新判定。
async function validateFundamentals(db: Db, sym: string, item: FundamentalsItem) {
  const notes: string[] = [];
  const qualityLogs: string[] = [];
  const quoteRows = await db.select().from(schema.quotes).where(eq(schema.quotes.symbol, sym)).limit(1);
  const price = quoteRows[0]?.price ?? null;
  const marketCap = quoteRows[0]?.marketCap ?? null;
  const prevRows = await db.select().from(schema.fundamentals).where(eq(schema.fundamentals.symbol, sym)).limit(1);
  const prev = prevRows[0];
  const today = etDate();
  // 上次基本面更新之后、今天之前（含今天）是否有财报发布事件
  let earningsSincePrev = false;
  if (prev) {
    const prevDate = prev.updatedAt.toISOString().slice(0, 10);
    const evs = await db.select().from(schema.earnings).where(eq(schema.earnings.symbol, sym));
    earningsSincePrev = evs.some((e) => e.reportDate > prevDate && e.reportDate <= today);
  }
  const source = item.source ?? prev?.source ?? "公开来源提炼";

  // --- PE 校验 ---
  let pe: number | null = null;
  let pePeriod: string | null = null;
  let peSource: string | null = null;
  let peValid = true;
  let peNote: string | null = null;
  if (item.pe != null) {
    pePeriod = item.pe_period;
    peSource = item.source ?? null;
    let reason: string | null = null;
    if (!(item.pe > 0) || item.pe > 500) {
      reason = `PE ${item.pe} 超出合理区间 0–500`;
    } else if (!item.pe_period) {
      reason = "PE 缺期间标注（须标注 TTM 等期间）";
    } else {
      const epsTtm = isTtmPeriod(item.eps_period) ? parseEpsNumber(item.eps) : null;
      if (price != null && epsTtm != null && epsTtm > 0) {
        const implied = price / epsTtm;
        const dev = Math.abs(item.pe - implied) / implied;
        if (dev > 0.15) {
          reason = `PE 与价格/EPS(TTM) 交叉验算偏差 ${(dev * 100).toFixed(1)}%（>15%）：PE ${item.pe} vs 推算 ${implied.toFixed(2)}`;
        }
      }
      if (!reason && prev?.pe != null && prev.pe > 0 && prev.pePeriod != null && !earningsSincePrev) {
        const chg = Math.abs(item.pe - prev.pe) / prev.pe;
        if (chg > 0.1) {
          reason = `PE 连续两次刷新变化 ${(chg * 100).toFixed(1)}%（>10%，${prev.pe} → ${item.pe}）且期间无财报事件`;
        }
      }
    }
    if (reason) {
      peValid = false;
      peNote = reason;
      notes.push(`PE 不可用：${reason}`);
      qualityLogs.push(`${sym} PE 提炼值 ${item.pe} 未通过校验：${reason}`);
      pe = null;
    } else {
      pe = item.pe;
    }
  } else if (prev?.pe != null && prev.pePeriod != null && prev.peValid === 1) {
    // 本次未提炼到 PE：仅沿用曾通过校验的存量值
    pe = prev.pe;
    pePeriod = prev.pePeriod;
    peSource = prev.peSource;
  }

  // --- EPS 校验 ---
  let epsStr: string | null = null;
  let epsPeriod: string | null = null;
  if (item.eps != null) {
    const epsNum = parseEpsNumber(item.eps);
    let reason: string | null = null;
    if (!item.eps_period) {
      reason = "EPS 缺期间标注（须标注季度/TTM/年度）";
    } else if (isQuarterPeriod(item.eps_period) && epsNum != null && Math.abs(epsNum) > 50) {
      reason = `季度 EPS ${item.eps} 绝对值超过 50 美元上限`;
    } else if (isQuarterPeriod(item.eps_period) && epsNum != null && epsNum > 0 && pe != null && price != null) {
      const ttmImplied = price / pe;
      if (ttmImplied > 0 && epsNum > ttmImplied) {
        reason = `季度 EPS ${item.eps} 高于 TTM EPS 推算值 ${ttmImplied.toFixed(2)}（价格/PE），不合常理`;
      }
    }
    if (!reason && epsNum != null && prev?.earningsSummary && !earningsSincePrev) {
      const prevEps = parseEpsNumber(/EPS\s*([^\s；]+)/.exec(prev.earningsSummary)?.[1] ?? null);
      if (prevEps != null && prevEps !== 0 && Math.abs(epsNum - prevEps) / Math.abs(prevEps) > 0.1) {
        reason = `EPS 连续两次刷新变化超过 10%（${prevEps} → ${epsNum}）且期间无财报事件`;
      }
    }
    if (reason) {
      notes.push(`EPS 不可用：${reason}`);
      qualityLogs.push(`${sym} EPS 提炼值 ${item.eps} 未通过校验：${reason}`);
    } else {
      epsStr = item.eps;
      epsPeriod = item.eps_period;
    }
  }

  // --- 营收校验 ---
  let revStr: string | null = null;
  let revPeriod: string | null = null;
  if (item.revenue != null) {
    const revB = parseRevenueBillions(item.revenue);
    let reason: string | null = null;
    if (!item.revenue_period) {
      reason = "营收缺期间标注（须标注季度/TTM/年度）";
    } else if (revB != null && marketCap != null && marketCap > 0) {
      const capB = marketCap / 1e9;
      if (isQuarterPeriod(item.revenue_period) && revB > capB * 0.25) {
        reason = `季度营收 ${item.revenue} 超过市值（$${capB.toFixed(0)}B）的 25%，不合常理`;
      } else if (isTtmPeriod(item.revenue_period) && revB > capB) {
        reason = `TTM 营收 ${item.revenue} 超过市值（$${capB.toFixed(0)}B），不合常理`;
      }
    }
    if (!reason && revB != null && prev?.earningsSummary && !earningsSincePrev) {
      const prevRevB = parseRevenueBillions(/营收\s*([^\s；]+)/.exec(prev.earningsSummary)?.[1] ?? null);
      if (prevRevB != null && prevRevB > 0 && Math.abs(revB - prevRevB) / prevRevB > 0.1) {
        reason = `营收连续两次刷新变化超过 10%（$${prevRevB}B → $${revB}B）且期间无财报事件`;
      }
    }
    if (reason) {
      notes.push(`营收不可用：${reason}`);
      qualityLogs.push(`${sym} 营收提炼值 ${item.revenue} 未通过校验：${reason}`);
    } else {
      revStr = item.revenue;
      revPeriod = item.revenue_period;
    }
  }

  // --- 财报摘要组装（只含通过校验的字段，期间随文标注） ---
  const parts: string[] = [];
  if (revStr) parts.push(`营收 ${revStr}（${revPeriod ?? "期间未标注"}）`);
  if (item.net_income) parts.push(`净利润 ${item.net_income}`);
  if (epsStr) parts.push(`EPS ${epsStr}（${epsPeriod ?? "期间未标注"}）`);
  let earningsSummary: string | null = null;
  let summaryPeriod: string | null = null;
  if (parts.length > 0) {
    earningsSummary = parts.join("；");
    summaryPeriod = epsPeriod ?? revPeriod;
  } else if (prev?.earningsSummary && prev.epsPeriod != null) {
    // 仅沿用带期间标注（即曾通过校验）的存量摘要；旧口径存量不沿用
    earningsSummary = prev.earningsSummary;
    summaryPeriod = prev.epsPeriod;
  } else if (prev?.earningsSummary) {
    notes.push("存量财报摘要缺期间标注，未通过校验，未沿用（下次提炼到带期间数据后恢复）");
  }

  return {
    pe,
    pePeriod,
    peSource,
    peValid,
    peNote,
    forwardPe: item.forward_pe ?? prev?.forwardPe ?? null,
    pePercentile: item.pe_percentile ?? prev?.pePercentile ?? null,
    earningsSummary,
    epsPeriod: summaryPeriod,
    guidance: item.guidance ?? prev?.guidance ?? null,
    estimateChange: item.estimate_change ?? prev?.estimateChange ?? null,
    source,
    qualityNote: notes.length > 0 ? notes.join("；") : (prev?.qualityNote ?? null),
    qualityLogs,
  };
}

// ---------- 资讯刷新（分步独立执行 + 单步超时隔离，IMP-003） ----------
// 新闻 / 财报 / 市场指标 / 基本面四步各自独立并行执行：任一步失败立即写
// 一条失败运行记录（失败步、失败原因、下次重试时间），不等待、不在本次
// 调用内重试（旧版调用内间隔 60 秒重试使单次调用在 120 秒 worker 上限
// 处整体超时，已废弃），继续执行其余步骤。上次失败的步骤在下一次
// refreshNews / 定时刷新时优先重试，运行记录写明是重试。单次调用返回
// 分步汇总（每步成功/失败、耗时、落库条数）。

async function refreshNewsInternal(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  await ensureSeeded(db);
  const started = new Date();
  const watch = await db.select().from(schema.watchlist);
  const symbols = watch.map((w) => w.symbol);
  const errors: string[] = [];
  let newsAdded = 0;
  let earningsAdded = 0;
  let fundamentalsUpdated = 0;

  const trim = (rs: SearchResult[], n: number) =>
    rs
      .filter((r) => r.url)
      .slice(0, n)
      .map((r) => ({
        title: r.title.slice(0, 160),
        url: r.url,
        source: r.source,
        snippet: (r.snippet ?? "").slice(0, 220),
        published_at: r.published_at,
      }));

  // 先并行完成全部搜索（快，单条失败返回空），再分步提炼与落库。
  // 财报改为逐标的定向搜索（实测组合查询命不中具体日期，逐个搜 Zacks/
  // TipRanks 等日历页可得明确日期），每条结果带 symbol_hint 供提炼对齐。
  // 指数前收定向搜索：按最近交易日日期锚定（日期由交易日历确定性计算），
  // 使结果命中含连续两日收盘表的页面（YCharts/TradeSmith 等），提炼才能
  // 给出 prev_close / point_change 供涨跌幅验算；泛查「previous close」
  // 实测只会命中 CFD 与过期序列。
  const lastTd = marketStatusNow().lastTradingDay;
  const lastTdLong = new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${lastTd}T12:00:00Z`));
  const [newsSearch, spxSearch, nasPrevSearch, spxPrevSearch, vixSearch, yieldSearch, dxySearch, fgSearch, earnSearches, fundSearches] = await Promise.all([
    safeSearch(ctx, `US stock market news today ${symbols.slice(0, 7).join(" ")}`),
    safeSearch(ctx, "S&P 500 index closing value today Nasdaq 100 index close"),
    safeSearch(ctx, `Nasdaq-100 index close ${lastTdLong} historical data`),
    safeSearch(ctx, `S&P 500 index close ${lastTdLong} historical data`),
    safeSearch(ctx, "VIX index today closing level"),
    safeSearch(ctx, "10 year treasury yield today close percent"),
    safeSearch(ctx, "US dollar index DXY today close"),
    safeSearch(ctx, "CNN Fear and Greed Index today value"),
    Promise.all(
      symbols.map(async (s) => {
        const rs = await safeSearch(ctx, `${s} next earnings report date earnings calendar`);
        return { symbol: s, results: rs };
      }),
    ),
    Promise.all(
      symbols.map(async (s) => {
        const rs = await safeSearch(
          ctx,
          `${s} stock PE ratio forward PE valuation latest quarterly earnings revenue net income EPS guidance analyst estimates revision`,
        );
        return { symbol: s, results: rs };
      }),
    ),
  ]);
  const newsPool = trim(newsSearch, 10);
  const earnPool = earnSearches.flatMap(({ symbol, results }) =>
    results
      .filter((r) => r.url)
      .slice(0, 3)
      .map((r) => ({
        symbol_hint: symbol,
        title: r.title.slice(0, 160),
        url: r.url,
        source: r.source,
        snippet: (r.snippet ?? "").slice(0, 260),
        published_at: r.published_at,
      })),
  );
  // 指数池用更长的 snippet（380 字）：连续两日收盘表通常在摘要后段，
  // 220 字会把前一交易日那一行截掉，验算就没有输入。
  const trimLong = (rs: SearchResult[], n: number) =>
    rs
      .filter((r) => r.url)
      .slice(0, n)
      .map((r) => ({
        title: r.title.slice(0, 160),
        url: r.url,
        source: r.source,
        snippet: (r.snippet ?? "").slice(0, 380),
        published_at: r.published_at,
      }));
  const indPool = trimLong([...spxSearch, ...nasPrevSearch, ...spxPrevSearch, ...vixSearch, ...yieldSearch, ...dxySearch, ...fgSearch], 20);
  const fundPool = fundSearches.flatMap(({ symbol, results }) =>
    results
      .filter((r) => r.url)
      .slice(0, 3)
      .map((r) => ({
        symbol_hint: symbol,
        title: r.title.slice(0, 160),
        url: r.url,
        source: r.source,
        snippet: (r.snippet ?? "").slice(0, 300),
        published_at: r.published_at,
      })),
  );

  const earnPrompt = (pool: typeof earnPool) =>
    `下面是逐个公司定向搜索的网页结果（symbol_hint 是该组结果对应的公司代码）。请提取每家公司下一次财报发布日期：只提取结果中有明确日期依据的条目；symbol 用 symbol_hint 的代码（除非结果明确说的是另一家公司）；report_date 用 YYYY-MM-DD（原文如 02/24/2027 需换算）；timing 填「盘前」「盘后」或 null（未确认/estimated 也填 null 并在 source 后不加说明）；eps_est 填一致预期 EPS 的原文字符串（如 "$2.88"），没有则 null；source 填来源网站名。同一公司多条结果日期一致时只输出一条；相互矛盾时取标注 confirmed 的那条，都未确认则省略。找不到依据的公司不要编造，直接省略。\n\n${JSON.stringify(pool)}`;

  // 待重试步骤推导：扫描最近的分步运行记录，取每步最近一条结果；最近
  // 一条为失败的步骤即为待重试，本次运行优先执行并在记录中标注重试。
  const recentRuns = await db
    .select()
    .from(schema.refreshRuns)
    .where(eq(schema.refreshRuns.kind, "news"))
    .orderBy(desc(schema.refreshRuns.id))
    .limit(60);
  const lastStepOk = new Map<string, boolean>();
  for (const r of recentRuns) {
    const m = /^资讯刷新步骤\[(.+?)\]：(.*)$/.exec(r.detail);
    if (!m || m[1] == null || m[2] == null) continue;
    const stepName = m[1];
    const rest = m[2];
    if (lastStepOk.has(stepName)) continue;
    if (rest.startsWith("成功") || rest.startsWith("重试成功")) lastStepOk.set(stepName, true);
    else if (rest.startsWith("失败") || rest.startsWith("首次失败") || rest.startsWith("重试仍失败")) lastStepOk.set(stepName, false);
  }
  const pendingRetry = new Set([...lastStepOk].filter(([, ok]) => !ok).map(([n]) => n));

  // 单步隔离执行器：每步独立写运行记录。失败时立即落一条失败记录（失败
  // 步、失败原因、下次重试时间），不在本次调用内等待或重试，继续其余
  // 步骤；成功/失败均记录耗时与落库条数，供调用方汇总。
  type StepOutcome = { step: string; ok: boolean; detail: string; durationMs: number; count: number | null; retry: boolean };
  const runStep = async (
    name: string,
    fn: () => Promise<number>,
    isRetry: boolean,
  ): Promise<{ ok: boolean; value: number | null; outcome: StepOutcome }> => {
    const t0 = new Date();
    try {
      const v = await fn();
      const durationMs = Date.now() - t0.getTime();
      const outcome: StepOutcome = {
        step: name,
        ok: true,
        detail: isRetry ? "重试成功" : "成功",
        durationMs,
        count: v,
        retry: isRetry,
      };
      await logRun(
        db,
        "news",
        "ok",
        `资讯刷新步骤[${name}]：${isRetry ? "重试成功（上次失败，本次优先重试）" : "成功"}；落库 ${v} 项；耗时 ${(durationMs / 1000).toFixed(1)} 秒`,
        t0,
      );
      return { ok: true, value: v, outcome };
    } catch (e) {
      const reason = e instanceof Error ? e.message.slice(0, 120) : "未知错误";
      const durationMs = Date.now() - t0.getTime();
      const outcome: StepOutcome = {
        step: name,
        ok: false,
        detail: `失败：${reason}`,
        durationMs,
        count: null,
        retry: isRetry,
      };
      errors.push(`${name}：${reason}`);
      await logRun(
        db,
        "news",
        "error",
        `资讯刷新步骤[${name}]：${isRetry ? "重试仍失败" : "失败"}：${reason}；下次重试时间：${nextNewsRetryLabel(new Date())}`,
        t0,
      );
      return { ok: false, value: null, outcome };
    }
  };

  // 步骤一：重大新闻提炼与落库
  const stepNews = async (): Promise<number> => {
    if (newsPool.length === 0) return 0;
    const out = await ctx.inference.complete(
      `下面是网页搜索结果。从中挑选与这些美股标的相关的重大新闻：${symbols.join("、")}，以及影响美股大盘的宏观/美联储新闻。只保留真正重要的（财报、指引、并购、监管、重大产品、宏观数据、美联储），剔除行情报价页、广告和无关内容，最多 10 条。url 必须逐字复制搜索结果中的链接，不得改写或编造；symbols 只填新闻明确涉及的标的代码（大盘新闻可为空数组）；published_at 有明确发布时间才填（有具体时间填完整时间字符串，只有日期填 YYYY-MM-DD），否则为 null（页面会标注「来源待核实」，不得用抓取时间冒充发布时间）。\n\n${JSON.stringify(newsPool)}`,
      { schema: newsDistillSchema },
    );
    let added = 0;
    const urlSet = new Set(newsPool.map((r) => r.url));
    for (const item of out.items) {
      if (!urlSet.has(item.url)) continue;
      const res = await db
        .insert(schema.news)
        .values({
          urlHash: hashStr(item.url),
          title: item.title.slice(0, 300),
          url: item.url,
          source: item.source ?? "",
          publishedAt: item.published_at,
          symbols: item.symbols.filter((s) => symbols.includes(s.toUpperCase())).join(","),
        })
        .onConflictDoNothing()
        .returning({ id: schema.news.id });
      added += res.length;
    }
    const allNews = await db.select({ id: schema.news.id }).from(schema.news).orderBy(desc(schema.news.id));
    if (allNews.length > 200) {
      const stale = allNews.slice(200).map((n) => n.id);
      await db.delete(schema.news).where(inArray(schema.news.id, stale));
    }
    return added;
  };

  // 步骤二：财报日历提炼与落库
  const stepEarnings = async (): Promise<number> => {
    if (earnPool.length === 0) return 0;
    const out = await ctx.inference.complete(earnPrompt(earnPool), { schema: earningsDistillSchema });
    let added = 0;
    const today = etDate();
    for (const item of out.items) {
      const sym = item.symbol.toUpperCase();
      if (!symbols.includes(sym)) continue;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(item.report_date) || item.report_date < today) continue;
      const existing = await db.select().from(schema.earnings).where(eq(schema.earnings.symbol, sym));
      if (existing.some((e) => e.reportDate === item.report_date)) continue;
      await db.insert(schema.earnings).values({
        symbol: sym,
        reportDate: item.report_date,
        timing: item.timing,
        epsEst: item.eps_est,
        source: item.source,
        note: "来自公开财报日历搜索，可能调整",
      });
      added++;
    }
    return added;
  };

  // 步骤三：基本面与估值提炼、确定性校验（IMP-002）与落库
  const stepFundamentals = async (): Promise<number> => {
    if (fundPool.length === 0) return 0;
    const out = await ctx.inference.complete(
      `下面是逐个公司定向搜索的网页结果（symbol_hint 是该组结果对应的公司代码）。请为每家公司提取估值与基本面字段，只提取结果中有明确数字或原文依据的，没有依据的一律填 null，绝不估算或用其他公司的数据顶替：pe = 当前市盈率 PE（纯数字）；pe_period = 该 PE 的期间标注，原文为 TTM/trailing twelve months 填 "TTM"，原文未说明期间则填 null（缺期间的 PE 会被系统判为不可用）；forward_pe = Forward PE（纯数字）；pe_percentile = 历史 PE 分位（0-100 的数字），仅当结果明确写出该公司 PE 处于历史百分位时才填，否则 null；revenue / net_income / eps = 最近一期财报的营收、净利润、EPS 原文字符串（如 "$57.1B"），没有则 null；revenue_period / eps_period = 该数字对应的期间标注，原文明确是某个季度填 "季度（原文期间，如 FY2027 Q3）"，是 TTM 填 "TTM"，是年度填 "年度"，原文未说明期间填 null（缺期间的数字会被系统判为不可用）；guidance = 公司最新指引的原文要点（简短），没有则 null；estimate_change = 未来盈利预期（一致预期 EPS/营收）近期上调或下调的原文要点，没有则 null；source = 主要依据的来源网站名。\n\n${JSON.stringify(fundPool)}`,
      { schema: fundamentalsDistillSchema },
    );
    let updated = 0;
    const qualityLines: string[] = [];
    for (const item of out.items) {
      const sym = item.symbol.toUpperCase();
      if (!symbols.includes(sym)) continue;
      const hasAny =
        item.pe != null ||
        item.forward_pe != null ||
        item.pe_percentile != null ||
        item.revenue != null ||
        item.net_income != null ||
        item.eps != null ||
        item.guidance != null ||
        item.estimate_change != null;
      if (!hasAny) continue;
      const v = await validateFundamentals(db, sym, item);
      qualityLines.push(...v.qualityLogs);
      const vals = {
        pe: v.pe,
        forwardPe: v.forwardPe,
        pePercentile: v.pePercentile,
        earningsSummary: v.earningsSummary,
        guidance: v.guidance,
        estimateChange: v.estimateChange,
        source: v.source,
        asOf: etDate(),
        pePeriod: v.pePeriod,
        peSource: v.peSource,
        peValid: v.peValid ? 1 : 0,
        peNote: v.peNote,
        epsPeriod: v.epsPeriod,
        qualityNote: v.qualityNote,
        updatedAt: new Date(),
      };
      await db
        .insert(schema.fundamentals)
        .values({ symbol: sym, ...vals })
        .onConflictDoUpdate({ target: schema.fundamentals.symbol, set: vals });
      updated++;
    }
    if (qualityLines.length > 0) {
      await logRun(db, "quality", "ok", `数据质量校验拦截 ${qualityLines.length} 项：${qualityLines.join("；")}`.slice(0, 500), new Date());
    }
    return updated;
  };

  // 步骤四：市场指标（指数/VIX/10Y/DXY/恐惧贪婪）提炼、指数验算、落库与预警评估
  // 返回本次实际取得数值并落库的指标个数（供分步汇总的落库条数）
  const stepIndicators = async (): Promise<number> => {
    const attemptedAt = new Date();
    const miSource = "公开来源提炼（指数收盘口径，可能延迟）";
    let distilled: z.infer<typeof indicatorDistillSchema>;
    try {
      if (indPool.length === 0) throw new Error("搜索结果为空，无可提炼数据");
      distilled = await ctx.inference.complete(
        `下面是网页搜索结果。请提取以下指标的最新数值（只能用搜索结果中有明确数字依据的，找不到就填 null，绝不估算、绝不用差价合约/CFD 报价冒充指数）：1) 标普500指数（S&P 500）最新收盘点位、当日涨跌幅 %、当日点位涨跌 point_change（如「下跌 18.11 点」填 -18.11）与前一交易日收盘点位 prev_close；2) 纳斯达克100指数（Nasdaq-100，注意不是 Nasdaq Composite 综合指数，两者数值不同不得混用）最新收盘点位、当日涨跌幅 %、当日点位涨跌 point_change 与前一交易日收盘点位 prev_close；同一指数的点位、涨跌幅、点位涨跌必须来自同一条来源、同一交易日，不得跨来源拼接；3) VIX 恐慌指数最新点位；4) 美国10年期国债收益率（百分数，如 4.25 表示 4.25%）；5) 美元指数 DXY 最新点位；6) CNN 恐惧与贪婪指数（0-100）及其英文等级标签（如 Fear/Greed/Extreme Fear）。prev_close 只能填结果中明确给出的前收点位，没有就填 null（系统会用点位与前收自动验算涨跌幅，提炼的涨跌幅仅作参考）。as_of 填该数值对应的日期（YYYY-MM-DD），不确定则 null。\n\n${JSON.stringify(indPool)}`,
        { schema: indicatorDistillSchema },
      );
    } catch (e) {
      // 提炼失败：六项指标全部记一次尝试时间，状态页可见失败痕迹，然后抛出由隔离器记录失败（下次触发时优先重试）
      for (const key of MARKET_KEYS) {
        await db
          .update(schema.marketIndicators)
          .set({ lastAttemptAt: attemptedAt })
          .where(eq(schema.marketIndicators.key, key));
      }
      throw e;
    }
    // 市场指标落库：每次尝试都记录 lastAttemptAt；取得数值才更新 value 并
    // 记录 fetchedAt。取不到时保留旧值（或 null=不可用），绝不编造。
    const put = async (
      key: string,
      value: number | null,
      asOf: string | null,
      changePct?: number | null,
      note?: string | null,
    ) => {
      if (value == null) {
        await db
          .update(schema.marketIndicators)
          .set({ lastAttemptAt: attemptedAt })
          .where(eq(schema.marketIndicators.key, key));
        return;
      }
      await db
        .update(schema.marketIndicators)
        .set({
          value,
          changePct: changePct ?? null,
          asOf,
          source: miSource,
          note: note ?? null,
          fetchedAt: attemptedAt,
          lastAttemptAt: attemptedAt,
        })
        .where(eq(schema.marketIndicators.key, key));
    };
    // 指数涨跌幅验算（确定性）：提炼的 change_pct 不直接采信。优先用提炼
    // 给出的前收点位验算；没有前收时，若新 as_of 恰为已存储 as_of 的下一
    // 交易日，用已存储点位验算。验算值与提炼值相差 >0.05 个百分点时以
    // 验算值为准并在 note 中标注（NAS100 曾因文本提炼未验算写入 -0.66%，
    // 实际应为 (26046.90-26214.17)/26214.17 = -0.64%）。
    const storedMi = await db.select().from(schema.marketIndicators);
    const storedMap = new Map(storedMi.map((m) => [m.key, m]));
    const putIndex = async (
      key: "SPX" | "NAS100",
      value: number | null,
      changePct: number | null,
      prevClose: number | null,
      pointChange: number | null,
      asOf: string | null,
    ) => {
      if (value == null) {
        await put(key, null, asOf);
        return;
      }
      let finalChange = changePct;
      let note: string | null = null;
      let computed: number | null = null;
      // 前收的两个来源：提炼直接给出的 prev_close，或由点位涨跌反推
      // （prev_close = value - point_change，两者来自同一条来源同一日）
      const effectivePrevClose =
        prevClose != null && prevClose > 0
          ? prevClose
          : pointChange != null
            ? value - pointChange
            : null;
      if (effectivePrevClose != null && effectivePrevClose > 0) {
        computed = ((value - effectivePrevClose) / effectivePrevClose) * 100;
      } else {
        const stored = storedMap.get(key);
        if (stored?.value != null && stored.asOf && asOf && prevTradingDay(asOf) === stored.asOf) {
          computed = ((value - stored.value) / stored.value) * 100;
        }
      }
      if (computed != null) {
        // 只要能验算就以计算值为准（保留两位小数）；提炼文本值历次出现
        // -0.66 / -0.62 等漂移，正确值 (26046.90-26214.17)/26214.17=-0.64
        const rounded = Math.round(computed * 100) / 100;
        if (finalChange == null || Math.abs(rounded - finalChange) > 0.005) {
          note = "涨跌幅经点位与前收验算（以计算值为准）";
        }
        finalChange = rounded;
      }
      await put(key, value, asOf, finalChange, note);
    };
    await putIndex("SPX", distilled.spx.value, distilled.spx.change_pct, distilled.spx.prev_close, distilled.spx.point_change, distilled.spx.as_of);
    await putIndex("NAS100", distilled.nas100.value, distilled.nas100.change_pct, distilled.nas100.prev_close, distilled.nas100.point_change, distilled.nas100.as_of);
    await put("VIX", distilled.vix.value, distilled.vix.as_of);
    await put("TNX10Y", distilled.tnx10y.value, distilled.tnx10y.as_of, null, "单位：%");
    await put("DXY", distilled.dxy.value, distilled.dxy.as_of);
    await put("FEAR_GREED", distilled.fear_greed.value, distilled.fear_greed.as_of, null, distilled.fear_greed.label);

    // 指数下跌预警（状态机跨越触发）
    const today = etDate();
    await evalIndexAlerts(
      db,
      { SPX: distilled.spx.change_pct, NAS100: distilled.nas100.change_pct },
      today,
    );

    // VIX 预警（状态机）：等级 = 已跨越的最高阈值序号；只在实际向上跨越
    // 时触发，同日只保留最高等级一条；跌回最低阈值以下自动恢复。
    const rulesRows = await db.select().from(schema.rules).limit(1);
    const levels = (rulesRows[0]?.vixLevels ?? "20,25,30,40")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0)
      .sort((a, b) => a - b);
    const vix = distilled.vix.value;
    if (vix != null && levels.length > 0) {
      let lvl = 0;
      levels.forEach((th, i) => {
        if (vix >= th) lvl = i + 1;
      });
      const ev = await evalCrossing(db, "vix", vix, lvl, COOLDOWN_MS.fast);
      if (ev.crossed && lvl > 0) {
        const highest = levels[lvl - 1] ?? 0;
        await insertAlertMaxLevel(db, {
          dedupKey: `vix:${highest}:${today}`,
          symbol: null,
          kind: "vix",
          level: highest >= 30 ? "critical" : "warn",
          title: `VIX 升至 ${vix.toFixed(1)}，突破 ${highest} 阈值`,
          detail: `由 ${ev.prevValue != null ? ev.prevValue.toFixed(1) : "—"} 向上跨越 ${highest} 阈值触发（同日只保留最高等级一条；6 小时冷却；跌回 ${levels[0]} 以下恢复）。恐慌指数处于高位，注意市场波动与流动性风险。`,
          match: (k) => k.startsWith("vix:") && k.endsWith(`:${today}`),
          rank: highest,
          rankOf: (k) => Number(k.split(":")[1] ?? 0) || 0,
          stateKey: "vix",
          value: vix,
        });
      }
      await touchAlertLifecycle(db, "vix", vix);
      if (ev.recovered) {
        await handleRecovery(db, {
          stateKey: "vix",
          kind: "vix",
          symbol: null,
          label: "VIX 恐慌指数",
          currentValue: vix,
          today,
        });
      }
    }
    return [distilled.spx.value, distilled.nas100.value, distilled.vix.value, distilled.tnx10y.value, distilled.dxy.value, distilled.fear_greed.value].filter(
      (v) => v != null,
    ).length;
  };

  // 四步并行、各自隔离：一步失败不影响其余三步的结果落库。上次失败的
  // 步骤排在前面优先执行（并行启动顺序），并在记录与汇总中标注重试。
  const stepDefs: { name: string; fn: () => Promise<number> }[] = [
    { name: "新闻", fn: stepNews },
    { name: "财报", fn: stepEarnings },
    { name: "基本面", fn: stepFundamentals },
    { name: "市场指标", fn: stepIndicators },
  ];
  const orderedDefs = [
    ...stepDefs.filter((s) => pendingRetry.has(s.name)),
    ...stepDefs.filter((s) => !pendingRetry.has(s.name)),
  ];
  const results = await Promise.all(orderedDefs.map((s) => runStep(s.name, s.fn, pendingRetry.has(s.name))));
  const stepOutcomes = results.map((r) => r.outcome);
  const byName = new Map(results.map((r, i) => [orderedDefs[i]?.name ?? "", r]));
  newsAdded = byName.get("新闻")?.value ?? 0;
  earningsAdded = byName.get("财报")?.value ?? 0;
  fundamentalsUpdated = byName.get("基本面")?.value ?? 0;

  const failedSteps = stepOutcomes.filter((s) => !s.ok);
  await logRun(
    db,
    "news",
    failedSteps.length >= 3 ? "error" : "ok",
    `新增新闻 ${newsAdded} 条、财报 ${earningsAdded} 条、基本面更新 ${fundamentalsUpdated} 个标的；分步结果：${stepOutcomes
      .map(
        (s) =>
          `${s.step}${s.retry ? "（重试）" : ""}${s.ok ? `成功，落库 ${s.count ?? 0} 项` : `失败（${s.detail}）`}，耗时 ${(s.durationMs / 1000).toFixed(1)} 秒`,
      )
      .join("；")}`,
    started,
  );
  ctx.invalidateQueries();
  return { newsAdded, earningsAdded, errors, steps: stepOutcomes };
}

// ---------- 报告生成 ----------

async function generateReportInternal(
  ctx: Ctx,
  kind: "daily" | "weekly" | "premarket",
  opts?: { scheduled?: boolean },
) {
  const db = ctx.db<typeof schema>();
  await ensureSeeded(db);
  const started = new Date();
  const now = new Date();
  const today = etDate(now);
  const status = marketStatusNow(now);

  // 会话日期（确定性，P0）：盘前报告会话日期 = 运行时刻美东当日（北京
  // 时间 22:00 运行 → 美东当日 09:00，开盘前 30 分钟）；盘后日报会话
  // 日期 = 运行时刻美东当日（北京时间次日 05:30 运行 → 美东当日 16:30，
  // 收盘后 30 分钟）。会话日期非交易日时：定时路径（scheduled）只写一条
  // 「休市跳过」运行记录，绝不生成下一个交易日的报告；手动生成则以最近
  // 交易日为会话日期并在报告头明确标注今日休市，数据截至该会话日收盘。
  const todayCal = calendarInfo(today);
  let sessionDate = today;
  let holidayNote: string | null = null;
  if (kind === "weekly") {
    sessionDate = status.lastTradingDay;
  } else if (!todayCal.isTradingDay) {
    const reason = todayCal.holidayName ?? "周末非交易日";
    if (opts?.scheduled) {
      const label = kind === "premarket" ? "盘前报告" : "盘后日报";
      const detail = `休市跳过：美东 ${today} 非交易日（${reason}），未生成${label}（不提前生成下一交易日报告）`;
      await logRun(db, "report", "ok", detail, started);
      ctx.invalidateQueries();
      return { id: 0, title: detail };
    }
    sessionDate = status.lastTradingDay;
    holidayNote = `美东 ${today} 休市（${reason}），本报告为手动生成：会话日期取最近交易日 ${sessionDate}，数据截至该日收盘，未生成下一交易日报告`;
  }

  const watch = await db.select().from(schema.watchlist);
  const quoteRows = await db.select().from(schema.quotes);
  const indRows = await db.select().from(schema.indicators);
  const miRows = await db.select().from(schema.marketIndicators);
  const posRows = await db.select().from(schema.positions);
  const newsRows = await db.select().from(schema.news).orderBy(desc(schema.news.id)).limit(12);
  const alertRows = await db.select().from(schema.alerts).orderBy(desc(schema.alerts.id)).limit(12);
  const earnRows = await db
    .select()
    .from(schema.earnings)
    .where(gte(schema.earnings.reportDate, today))
    .orderBy(asc(schema.earnings.reportDate))
    .limit(15);
  const fundRows = await db.select().from(schema.fundamentals);
  const fundMap = new Map(fundRows.map((f) => [f.symbol, f]));
  const prevReports = await db.select().from(schema.reports).orderBy(desc(schema.reports.id)).limit(1);
  const prevReport = prevReports[0] ?? null;

  const qMap = new Map(quoteRows.map((q) => [q.symbol, q]));
  const iMap = new Map(indRows.map((i) => [i.symbol, i]));
  const stockLines = watch.map((w) => {
    const q = qMap.get(w.symbol);
    const ind = iMap.get(w.symbol);
    const f = fundMap.get(w.symbol);
    return {
      代码: w.symbol,
      分组: w.grp === "core" ? "核心" : w.grp === "opportunity" ? "机会" : "自定义",
      价格USD: q?.price ?? null,
      当日涨跌pct: q?.changePct ?? null,
      距52周高回撤pct: ind?.dd52 ?? null,
      距252日高回撤pct: ind?.dd252 ?? null,
      距60日高回撤pct: ind?.dd60 ?? null,
      距20日高回撤pct: ind?.dd20 ?? null,
      RSI14: ind?.rsi14 ?? null,
      MA20: ind?.ma20 ?? null,
      MA50: ind?.ma50 ?? null,
      MA200: ind?.ma200 ?? null,
      PE: f?.pe ?? null,
      PE期间: f?.pePeriod ?? null,
      PE来源: f?.peSource ?? f?.source ?? null,
      PE校验说明: f
        ? f.pe != null
          ? "已通过确定性校验"
          : f.peValid === 0
            ? (f.peNote ?? "未通过校验，已置不可用")
            : "未取得带期间与来源标注且通过校验的 PE"
        : null,
      ForwardPE: f?.forwardPe ?? null,
      PE历史分位: f?.pePercentile ?? null,
      最近财报: f?.earningsSummary ?? null,
      财报期间: f?.epsPeriod ?? null,
      数据质量说明: f?.qualityNote ?? null,
      指引: f?.guidance ?? null,
      盈利预期变化: f?.estimateChange ?? null,
      参考支撑位: ind?.support ?? null,
      参考压力位: ind?.resistance ?? null,
    };
  });
  const posLines = posRows.map((p) => {
    const q = qMap.get(p.symbol);
    const mv = q?.price != null ? q.price * p.shares : null;
    const costTotal = p.cost * p.shares;
    return {
      代码: p.symbol,
      数量: p.shares,
      成本价: p.cost,
      现价: q?.price ?? null,
      浮盈亏USD: mv != null ? Math.round((mv - costTotal) * 100) / 100 : null,
      周期: p.horizon === "long" ? "长期核心" : "短中期",
    };
  });

  const dataBlock = JSON.stringify(
    {
      日期美东: today,
      市场指标: miRows.map((m) => ({ 指标: m.label, 数值: m.value, 涨跌pct: m.changePct, 数据时间: m.asOf, 备注: m.note })),
      标的: stockLines,
      持仓: posLines,
      近期预警: alertRows.map((a) => a.title),
      近期新闻: newsRows.map((n) => ({
        标题: n.title,
        来源: n.source,
        链接: n.url,
        发布时间: n.publishedAt ?? "来源待核实",
        涉及: n.symbols,
      })),
      未来财报: earnRows.map((e) => ({ 代码: e.symbol, 日期: e.reportDate, 时点: e.timing, 预期EPS: e.epsEst })),
    },
    null,
    1,
  );

  // ---------- 确定性报告组件（P1/P2/P3/P4，全部由已存储数据计算） ----------
  const f2 = (v: number | null | undefined, d = 2) => (v == null ? "不可用" : v.toFixed(d));
  const pctS = (v: number | null | undefined, d = 1) =>
    v == null ? "不可用" : `${v >= 0 && d === 2 ? "+" : ""}${v.toFixed(d)}%`;
  const ddS = (v: number | null | undefined) => (v == null ? "不可用" : `${v.toFixed(1)}%`);
  const cal = calendarInfo(sessionDate);
  const headerBlock = [
    `> 会话日期（美东）：${sessionDate}${kind === "premarket" ? "（盘前报告，实际开盘前 30 分钟生成）" : kind === "daily" ? "（盘后报告，收盘后 30 分钟生成）" : "（周报，数据截至该交易日）"}`,
    `> 报告生成时间：美东 ${fmtET(now)} / 北京时间 ${fmtBJ(now)}`,
    `> 市场状态：${status.phaseLabel}${cal.earlyClose ? `（提前收盘 ${cal.closeET} ET，${cal.earlyCloseNote ?? ""}）` : ""}；${cal.dstLabel}；交易时段 ${cal.openET}–${cal.closeET} ET（${cal.beijingSession}）`,
    `> 数据时效：个股行情为最近交易日 ${status.lastTradingDay} 收盘价（收盘价口径，币种美元 USD）；期货仅可表述为「期货指示方向」，不得写成个股预测；超过合理时效的报价不用于预测高开或低开。`,
    ...(holidayNote ? [`> 会话说明：${holidayNote}`] : []),
  ].join("\n");

  const miByKey = new Map(miRows.map((m) => [m.key, m]));
  const vixMi = miByKey.get("VIX");
  const spxMi = miByKey.get("SPX");
  const nasMi = miByKey.get("NAS100");
  const tnxMi = miByKey.get("TNX10Y");

  // 今日最值得关注的 3–5 个标的（确定性打分：回撤深度、当日波动、RSI
  // 超卖、7 日内财报临近），并逐项给出 P2 要求的七个要素。
  const earnSoon = new Map<string, (typeof earnRows)[number]>();
  for (const e of earnRows) {
    if (e.reportDate <= shiftDate(sessionDate, 7) && !earnSoon.has(e.symbol)) earnSoon.set(e.symbol, e);
  }
  type StockLine = (typeof stockLines)[number];
  const focusScore = (s: StockLine): number => {
    let sc = 0;
    if (s.距52周高回撤pct != null) sc += s.距52周高回撤pct;
    if (s.当日涨跌pct != null) sc += Math.abs(s.当日涨跌pct) * 2;
    if (s.RSI14 != null && s.RSI14 < 35) sc += (35 - s.RSI14) * 0.5;
    if (earnSoon.has(s.代码)) sc += 15;
    return sc;
  };
  const focusCandidates = stockLines
    .filter(
      (s) =>
        (s.距52周高回撤pct ?? 0) >= 10 ||
        Math.abs(s.当日涨跌pct ?? 0) >= 3 ||
        earnSoon.has(s.代码) ||
        (s.RSI14 != null && s.RSI14 < 35),
    )
    .sort((a, b) => focusScore(b) - focusScore(a));
  const focusList = (
    focusCandidates.length >= 3
      ? focusCandidates
      : [...stockLines].sort((a, b) => focusScore(b) - focusScore(a))
  ).slice(0, 5);

  const zoneFor = (s: StockLine): string => {
    const price = s.价格USD;
    if (price == null) return "不可用（现价缺失）";
    const levels: { v: number; label: string }[] = [];
    if (s.MA20 != null) levels.push({ v: s.MA20, label: "MA20" });
    if (s.MA50 != null) levels.push({ v: s.MA50, label: "MA50" });
    if (s.MA200 != null) levels.push({ v: s.MA200, label: "MA200" });
    if (s.参考支撑位 != null) levels.push({ v: s.参考支撑位, label: "近期支撑位" });
    const belowLv = levels.filter((l) => l.v < price).sort((a, b) => b.v - a.v);
    const top = belowLv[0];
    const second = belowLv[1];
    if (!top) return "现价下方暂无 MA/前期低点参考位（不可用），不设定观察区间";
    if (second)
      return `约 $${second.v.toFixed(2)}–$${top.v.toFixed(2)}（计算依据：${second.label} $${second.v.toFixed(2)} 与 ${top.label} $${top.v.toFixed(2)} 之间；为分批观察区间，不是目标价）`;
    return `约 $${(top.v * 0.97).toFixed(2)}–$${top.v.toFixed(2)}（计算依据：${top.label} $${top.v.toFixed(2)} 下方约 3% 缓冲；为分批观察区间，不是目标价）`;
  };

  const prevJudgmentRows = await db.select().from(schema.judgments).orderBy(desc(schema.judgments.id));
  const latestJudgment = new Map<string, (typeof prevJudgmentRows)[number]>();
  for (const j of prevJudgmentRows) if (!latestJudgment.has(j.symbol)) latestJudgment.set(j.symbol, j);

  const focusLines: string[] = [];
  focusList.forEach((s, idx) => {
    const why: string[] = [];
    if ((s.距52周高回撤pct ?? 0) >= 20) why.push(`距52周高回撤 ${f2(s.距52周高回撤pct, 1)}%，处于深度回撤区`);
    else if ((s.距52周高回撤pct ?? 0) >= 10) why.push(`距52周高回撤 ${f2(s.距52周高回撤pct, 1)}%`);
    if (Math.abs(s.当日涨跌pct ?? 0) >= 3) why.push(`当日波动 ${pctS(s.当日涨跌pct, 2)}`);
    if (s.RSI14 != null && s.RSI14 < 35) why.push(`RSI(14) ${f2(s.RSI14, 1)} 处于偏超卖区`);
    const soon = earnSoon.get(s.代码);
    if (soon) why.push(`${soon.reportDate} 发布财报${soon.epsEst ? `（预期 EPS ${soon.epsEst}）` : ""}`);
    if (why.length === 0) why.push("综合回撤与波动排序靠前");
    const risks: string[] = [];
    if ((s.距52周高回撤pct ?? 0) >= 20) risks.push("回撤主因尚未完全确认，存在基本面恶化未被证伪的可能");
    if (soon) risks.push("财报临近，业绩或指引不及预期可能放大波动");
    if (s.RSI14 != null && s.RSI14 < 30) risks.push("RSI 深度超卖，短线波动可能加剧");
    if (risks.length === 0) risks.push("主要风险为市场系统性波动与估值波动");
    const valText =
      s.PE == null && s.ForwardPE == null
        ? "不可用（PE 未取得带期间与来源标注且通过校验的数值）"
        : `PE ${s.PE == null ? "不可用" : `${f2(s.PE, 1)}（${s.PE期间 ?? "TTM"} · 来源 ${s.PE来源 ?? "未标注"}）`} / Forward PE ${f2(s.ForwardPE, 1)}，历史分位 ${s.PE历史分位 == null ? "不可用" : `${f2(s.PE历史分位, 0)}%`}；最近财报 ${s.最近财报 ?? "不可用"}；盈利预期变化：${s.盈利预期变化 ?? "不可用"}。仅凭估值倍数不能认定具备吸引力，需结合盈利预期与基本面证据判断`;
    const confirm: string[] = [];
    if (s.价格USD != null && s.MA20 != null && s.价格USD < s.MA20) confirm.push(`收盘重新站上 MA20（$${s.MA20.toFixed(2)}）`);
    if (s.RSI14 != null && s.RSI14 < 40) confirm.push("RSI(14) 回升至 40 以上");
    if (soon) confirm.push("财报营收与指引不低于一致预期");
    if (confirm.length === 0) confirm.push("收盘价站稳 MA20 且回撤不再扩大");
    const invalidate =
      s.参考支撑位 != null
        ? `若收盘有效跌破参考支撑位 $${s.参考支撑位.toFixed(2)} 且随后财报/指引证实基本面恶化，原「回撤主要来自估值与情绪」的判断失效，需重新评估`
        : "若财报证实营收/利润明显低于预期或指引大幅下修，原投资逻辑失效，需重新评估（技术参考位不可用）";
    const prevJ = latestJudgment.get(s.代码);
    const changeText = prevJ
      ? `较 ${prevJ.judgedDate} 的判断（依据价 $${f2(prevJ.basisPrice)}、当时回撤 ${ddS(prevJ.basisDd)}）：现价 $${f2(s.价格USD)}，期间价格变化 ${prevJ.basisPrice && s.价格USD ? pctS(((s.价格USD - prevJ.basisPrice) / prevJ.basisPrice) * 100, 2) : "不可用"}，当前回撤 ${ddS(s.距52周高回撤pct)}`
      : "暂无上一份判断记录（本次起纳入判断跟踪，见「判断跟踪」页）";
    focusLines.push(
      `### ${idx + 1}. ${s.代码}（现价 $${f2(s.价格USD)}，当日 ${pctS(s.当日涨跌pct, 2)}）`,
      `- 为什么值得关注：${why.join("；")}`,
      `- 当前主要风险：${risks.join("；")}`,
      `- 估值是否具备吸引力：${valText}`,
      `- 分批加仓观察价格区间：${zoneFor(s)}`,
      `- 需要等待的确认信号：${confirm.join("；")}`,
      `- 投资逻辑失效条件：${invalidate}`,
      `- 与昨日投资判断相比的变化：${changeText}`,
      "",
    );
  });

  // 关注判断写入判断跟踪表（同一标的同一会话日期只记一条）
  for (const s of focusList) {
    if (s.价格USD == null) continue;
    const dup = prevJudgmentRows.some(
      (j) => j.symbol === s.代码 && j.judgedDate === sessionDate && j.source === "report",
    );
    if (dup) continue;
    await db.insert(schema.judgments).values({
      symbol: s.代码,
      content: `报告关注：距52周高回撤 ${ddS(s.距52周高回撤pct)}，RSI(14) ${f2(s.RSI14, 1)}，观察区间 ${zoneFor(s)}`,
      basisPrice: s.价格USD,
      basisDd: s.距52周高回撤pct,
      judgedDate: sessionDate,
      source: "report",
    });
  }

  // 回撤 >20% 重点标的深度分析：四类下跌原因逐项列证据（确定性对照）
  const qqqLine = stockLines.find((s) => s.代码 === "QQQ");
  const semiSyms = ["NVDA", "AMD", "AVGO", "MU"];
  const semiDd = stockLines.filter((s) => semiSyms.includes(s.代码) && s.距52周高回撤pct != null);
  const semiAvgDd =
    semiDd.length > 0
      ? semiDd.reduce((a, s) => a + (s.距52周高回撤pct ?? 0), 0) / semiDd.length
      : null;
  const deepLines: string[] = [];
  for (const s of stockLines.filter((x) => (x.距52周高回撤pct ?? 0) >= 20)) {
    const excess =
      qqqLine?.距52周高回撤pct != null && s.距52周高回撤pct != null
        ? s.距52周高回撤pct - qqqLine.距52周高回撤pct
        : null;
    let verdict = "现有证据不足以归入单一类别，暂定「原因待确认」";
    if (excess != null && excess <= 5) verdict = "当前证据更支持以「市场系统性下跌」为主（个股回撤与大盘 ETF 接近）";
    else if (s.PE历史分位 != null && s.PE历史分位 >= 70)
      verdict = "当前证据更支持「估值回归」成分较高（PE 仍处历史高分位且价格大幅回落）";
    else if (semiSyms.includes(s.代码) && semiAvgDd != null && semiAvgDd >= 20)
      verdict = "当前证据更支持优先排查「行业周期变化」（半导体同业平均回撤同样超过 20%）";
    const missing: string[] = [];
    if (s.最近财报 == null) missing.push("最近财报核心指标（营收/净利润/EPS）不可用，无法排除基本面恶化");
    if (s.指引 == null) missing.push("公司指引不可用");
    if (s.PE历史分位 == null) missing.push("历史估值分位不可用，估值回归幅度无法量化");
    if (s.盈利预期变化 == null) missing.push("盈利预期变化不可用");
    deepLines.push(
      `### ${s.代码}（距52周高回撤 ${ddS(s.距52周高回撤pct)}，现价 $${f2(s.价格USD)}）`,
      `- 市场系统性下跌：QQQ 距52周高回撤 ${ddS(qqqLine?.距52周高回撤pct)}，标普500 ${f2(spxMi?.value)}（${pctS(spxMi?.changePct, 2)}），VIX ${f2(vixMi?.value, 1)}；本标的相对 QQQ 的超额回撤 ${excess == null ? "不可用" : `${excess.toFixed(1)} 个百分点`}`,
      `- 估值回归：PE ${s.PE == null ? "不可用" : `${f2(s.PE, 1)}（${s.PE期间 ?? "TTM"} · 来源 ${s.PE来源 ?? "未标注"}）`} / Forward PE ${f2(s.ForwardPE, 1)} / 历史分位 ${s.PE历史分位 == null ? "不可用" : `${f2(s.PE历史分位, 0)}%`}`,
      `- 行业周期变化：${semiSyms.includes(s.代码) ? `半导体同业（NVDA/AMD/AVGO/MU）平均距高回撤 ${semiAvgDd == null ? "不可用" : `${semiAvgDd.toFixed(1)}%`}，本标的 ${ddS(s.距52周高回撤pct)}` : "非半导体标的，行业对照以 QQQ/同业新闻为准（见资讯页）"}`,
      `- 公司基本面恶化：最近财报 ${s.最近财报 ?? "不可用"}；指引 ${s.指引 ?? "不可用"}；盈利预期变化 ${s.盈利预期变化 ?? "不可用"}`,
      `- 结论：${verdict}。还缺的证据：${missing.length > 0 ? missing.join("；") : "无（四类证据基本齐备）"}。回撤幅度本身不构成买入机会认定。`,
      "",
    );
  }

  // 持仓分类（确定性规则，仅分类参考，不给买卖结论）
  const posClassLines: string[] = [];
  if (posRows.length === 0) {
    posClassLines.push("持仓未录入，无法分类。");
  } else {
    for (const p of posRows) {
      const q = qMap.get(p.symbol);
      const ind = iMap.get(p.symbol);
      const price = q?.price ?? null;
      const pnlPct = price != null && p.cost > 0 ? ((price - p.cost) / p.cost) * 100 : null;
      const ddPeak =
        p.peakPrice != null && p.peakPrice > 0 && price != null
          ? ((p.peakPrice - price) / p.peakPrice) * 100
          : null;
      const threshold = p.horizon === "long" ? 25 : 15;
      let cls = "持有";
      let reason = `浮盈亏 ${pnlPct == null ? "不可用" : `${pnlPct.toFixed(1)}%`}，未触发任何复核阈值，按原投资周期持有观察`;
      if (ddPeak != null && ddPeak >= threshold) {
        cls = "减仓观察";
        reason = `自期间最高价回撤 ${ddPeak.toFixed(1)}% 已达${p.horizon === "long" ? "长期核心" : "短中期"}持仓复核阈值 ${threshold}%，需复核原投资逻辑是否失效（分类参考，非卖出结论）`;
      } else if (pnlPct != null && pnlPct >= 30 && ddPeak != null && ddPeak >= 8) {
        cls = "止盈观察";
        reason = `浮盈 ${pnlPct.toFixed(1)}% 且自期间高点回落 ${ddPeak.toFixed(1)}%，关注利润保护与仓位再平衡（分类参考，非卖出结论）`;
      } else if ((ind?.dd52 ?? 0) >= 20 && p.horizon === "long") {
        cls = "加仓观察";
        reason = `距52周高回撤 ${f2(ind?.dd52, 1)}% 处于深度回撤区，需等待确认信号后分批观察（分类参考，非买入结论）`;
      }
      posClassLines.push(`- ${p.symbol}【${cls}】：${reason}`);
    }
  }

  // 与上一份报告对比（只列新增事件与指标变化，无变化只写一行）
  const compareLines: string[] = [];
  if (!prevReport) {
    compareLines.push("- 暂无上一份报告可供对比。");
  } else {
    const since = prevReport.createdAt;
    const newAlertRows = await db
      .select()
      .from(schema.alerts)
      .where(gt(schema.alerts.createdAt, since))
      .orderBy(desc(schema.alerts.id))
      .limit(10);
    const newNewsRows = await db
      .select()
      .from(schema.news)
      .where(gt(schema.news.fetchedAt, since))
      .orderBy(desc(schema.news.id))
      .limit(10);
    compareLines.push(
      newAlertRows.length > 0
        ? `- 新增预警 ${newAlertRows.length} 条：${newAlertRows.map((a) => a.title).join("；")}`
        : "- 新增预警：无变化",
    );
    compareLines.push(
      newNewsRows.length > 0
        ? `- 新增新闻 ${newNewsRows.length} 条：${newNewsRows.map((n) => n.title).join("；")}`
        : "- 新增新闻：无变化",
    );
    const prevDateMatch = /^\d{4}-\d{2}-\d{2}/.exec(prevReport.period);
    const prevDate = prevDateMatch ? prevDateMatch[0] : null;
    const priceChanges: string[] = [];
    if (prevDate && prevDate < sessionDate) {
      for (const w of watch) {
        const bars = await db
          .select({ date: schema.dailyBars.date, close: schema.dailyBars.close })
          .from(schema.dailyBars)
          .where(eq(schema.dailyBars.symbol, w.symbol))
          .orderBy(asc(schema.dailyBars.date));
        const prevBar = [...bars].reverse().find((b) => b.date <= prevDate);
        const lastBar = bars[bars.length - 1];
        if (prevBar && lastBar && prevBar.date !== lastBar.date && prevBar.close > 0) {
          const chg = ((lastBar.close - prevBar.close) / prevBar.close) * 100;
          if (Math.abs(chg) >= 2) priceChanges.push(`${w.symbol} ${pctS(chg, 2)}（$${prevBar.close.toFixed(2)} → $${lastBar.close.toFixed(2)}）`);
        }
      }
    }
    compareLines.push(
      priceChanges.length > 0
        ? `- 价格显著变化（较上份报告会话日收盘，≥2%）：${priceChanges.join("；")}`
        : "- 价格显著变化：无变化",
    );
    compareLines.push("- 已知且没有变化的风险：无变化（不重复展开，见各节最新数据）");
  }

  // 核心摘要（P4，≤300 字，邮件正文直接引用本节）
  const riskLevel =
    vixMi?.value == null ? "不可用" : vixMi.value >= 30 ? "高" : vixMi.value >= 25 ? "中高" : vixMi.value >= 20 ? "中" : "低";
  const topEvent = prevReport
    ? ((await db
        .select()
        .from(schema.alerts)
        .where(gt(schema.alerts.createdAt, prevReport.createdAt))
        .orderBy(desc(schema.alerts.id))
        .limit(1))[0]?.title ?? newsRows[0]?.title ?? "无新增重大事件")
    : (newsRows[0]?.title ?? "无新增重大事件");
  const deepest = [...stockLines].sort((a, b) => (b.距52周高回撤pct ?? 0) - (a.距52周高回撤pct ?? 0))[0];
  let summaryText = `市场风险等级：${riskLevel}（VIX ${f2(vixMi?.value, 1)}）。今日最重要的新增事件：${topEvent.slice(0, 56)}。最值得关注的投资机会：${focusList[0] ? `${focusList[0].代码}（距52周高回撤 ${ddS(focusList[0].距52周高回撤pct)}，仅为研究优先级，不构成买入结论）` : "不可用"}。当前需要避免的风险：${deepest && (deepest.距52周高回撤pct ?? 0) >= 30 ? `${deepest.代码} 距高回撤 ${ddS(deepest.距52周高回撤pct)} 且下跌原因未完全确认，避免仅凭跌幅抄底` : "高波动环境下追涨杀跌"}。今日关键观察指标：标普500 ${f2(spxMi?.value)}、纳指100 ${f2(nasMi?.value)}、10年期收益率 ${tnxMi?.value == null ? "不可用" : `${tnxMi.value.toFixed(2)}%`}、VIX ${f2(vixMi?.value, 1)}。`;
  if (summaryText.length > 300) summaryText = summaryText.slice(0, 300);

  // P1 指标总表（确定性，日报与盘前报告固定包含）。PE/财报字段必须带
  // 期间与来源标注（IMP-002），无标注或未通过校验一律写不可用并附原因。
  const metricsLines = stockLines.map(
    (s) =>
      `- ${s.代码}：$${f2(s.价格USD)}（当日 ${pctS(s.当日涨跌pct, 2)}）；回撤 20日 ${ddS(s.距20日高回撤pct)} / 60日 ${ddS(s.距60日高回撤pct)} / 252日 ${ddS(s.距252日高回撤pct)} / 52周 ${ddS(s.距52周高回撤pct)}；MA20 $${f2(s.MA20)} / MA50 $${f2(s.MA50)} / MA200 $${f2(s.MA200)}；RSI(14) ${f2(s.RSI14, 1)}；PE ${s.PE == null ? `不可用${s.PE校验说明 ? `（${s.PE校验说明}）` : ""}` : `${f2(s.PE, 1)}（${s.PE期间 ?? "TTM"} · 来源 ${s.PE来源 ?? "未标注"}）`} / Forward PE ${f2(s.ForwardPE, 1)} / 历史分位 ${s.PE历史分位 == null ? "不可用" : `${f2(s.PE历史分位, 0)}%`}；最近财报 ${s.最近财报 ?? "不可用"}；盈利预期变化 ${s.盈利预期变化 ?? "不可用"}；参考支撑 $${f2(s.参考支撑位)} / 参考压力 $${f2(s.参考压力位)}（基于 MA 与前期高低点的参考位，不是预测）`,
  );

  const structure =
    kind === "daily" || kind === "premarket"
      ? "结构：## 市场总览（指数与风险指标）；## 标的表现（涨跌与主要驱动，区分事实与推测）；## 回撤与潜在机会（按回撤等级列出，逐一区分下跌类型：市场情绪/宏观/行业周期/基本面恶化/估值回归，证据不足时明确写「原因待确认」，并给出参考价格区间与分批建仓思路，不给确定性买卖结论）；## 持仓风险（浮盈亏、集中度、距期间高点回撤；长期核心持仓不因正常波动建议卖出）；## 明日关注（财报与事件）；## 风险提示。"
      : "结构：## 本周市场走势；## 风险指标变化；## 重点公司基本面与新闻回顾；## 最值得研究的投资机会排名（最多5个，附依据、主要风险、参考价格区间）；## 上周判断回顾（如无历史报告则写「暂无可回顾的上周报告」）；## 下周关注（宏观事件与财报）；## 下周关注价格区间汇总。";

  // AI 只在此处用于撰写分析；失败（超时等）时降级为确定性事实汇总，
  // 报告不落空，失败原因同时写进报告正文与运行记录。
  let content: string;
  let degradedReason = "";
  try {
    content = await ctx.inference.complete(
      `你是一名严谨的美股投资研究助手。基于下面这份真实监控数据，撰写一份简体中文${kind === "daily" ? "每日盘后" : kind === "premarket" ? "盘前" : "每周"}投资报告（Markdown 格式）。铁律：只能使用数据中给出的数字，数据为 null 的项写「不可用」，不得编造价格、财务数据或新闻；引用 PE、EPS、营收等财务数值时必须同时写出数据中给出的期间（如 TTM/季度）与来源字段，期间或来源缺失的数值一律写「不可用」；引用新闻时必须同时给出数据中提供的来源链接与发布时间，发布时间为「来源待核实」的只能标注来源待核实，不得只写媒体转述；期货只能写「期货指示方向」，不得据此预测个股高开/低开，更不得用过期收盘价预测开盘涨跌；明确区分「客观事实」与「分析判断」；不给出确定性的买入/卖出结论，只给研究优先级、参考区间和分批思路，并附风险提示。报告的会话日期、核心摘要、指标总表、重点标的深度分析、关注清单、持仓分类与对比章节由系统另行以确定性数据生成，你不要重复这些章节。${structure}\n\n数据：\n${dataBlock}`,
      { schema: z.string(), timeout_secs: 240 },
    );
  } catch (e) {
    degradedReason = e instanceof Error ? e.message.slice(0, 160) : "未知错误";
    const f2 = (v: number | null | undefined, d = 2) => (v == null ? "不可用" : v.toFixed(d));
    const lines: string[] = [
      `> 本报告为降级版事实汇总：AI 分析生成失败（${degradedReason}），以下内容全部由已存储的真实监控数据确定性生成，不含分析判断。`,
      "",
      "## 市场总览（客观事实）",
      ...miRows.map(
        (m) =>
          `- ${m.label}：${m.value == null ? "不可用" : m.key === "TNX10Y" ? `${m.value.toFixed(2)}%` : f2(m.value)}${m.changePct != null ? `（${m.changePct >= 0 ? "+" : ""}${m.changePct.toFixed(2)}%）` : ""}，数据时间 ${m.asOf ?? "未知"}，来源 ${m.source || "未标注"}`,
      ),
      "",
      "## 标的表现（客观事实）",
      ...stockLines.map(
        (s) =>
          `- ${s.代码}（${s.分组}）：$${f2(s.价格USD)}，当日 ${s.当日涨跌pct == null ? "不可用" : `${s.当日涨跌pct >= 0 ? "+" : ""}${s.当日涨跌pct.toFixed(2)}%`}，距52周高回撤 ${s.距52周高回撤pct == null ? "不可用" : `${s.距52周高回撤pct.toFixed(1)}%`}，RSI(14) ${f2(s.RSI14, 1)}`,
      ),
      "",
      "## 持仓（客观事实）",
      ...(posLines.length > 0
        ? posLines.map(
            (p) =>
              `- ${p.代码}：${p.数量} 股，成本 $${f2(p.成本价)}，现价 $${f2(p.现价)}，浮盈亏 ${p.浮盈亏USD == null ? "不可用" : `$${p.浮盈亏USD.toFixed(2)}`}（${p.周期}）`,
          )
        : ["- 暂无持仓记录。"]),
      "",
      "## 近期预警（客观事实）",
      ...(alertRows.length > 0 ? alertRows.map((a) => `- ${a.title}`) : ["- 暂无预警记录。"]),
      "",
      "## 近期新闻标题（客观事实）",
      ...(newsRows.length > 0
        ? newsRows.map((n) => `- ${n.title}（${n.source || "未知来源"}）`)
        : ["- 暂无新闻记录。"]),
      "",
      "## 未来财报（客观事实）",
      ...(earnRows.length > 0
        ? earnRows.map((er) => `- ${er.symbol}：${er.reportDate}${er.timing ? ` ${er.timing}` : ""}${er.epsEst ? `，预期EPS ${er.epsEst}` : ""}`)
        : ["- 财报日历暂无记录（不可用）。"]),
      "",
      "## 说明",
      "本报告因 AI 生成失败而降级为事实汇总；下跌原因区分、机会评估等分析判断待 AI 恢复后在下一期报告中补充。以上均为客观事实罗列，不构成投资建议。",
    ];
    content = lines.join("\n");
  }

  // 组装：确定性头部 + 核心摘要 + AI 正文（或降级事实汇总）+ 确定性附录
  const appendixParts: string[] = [
    "## 指标总表（确定性计算）",
    ...metricsLines,
    "",
    "## 与上一份报告对比",
    ...compareLines,
  ];
  if (kind !== "weekly") {
    appendixParts.push(
      "",
      "## 重点标的深度分析（回撤超过 20%）",
      ...(deepLines.length > 0 ? deepLines : ["- 当前无回撤超过 20% 的标的。"]),
      "",
      "## 今日最值得关注的标的",
      ...focusLines,
      "",
      "## 持仓分类",
      ...posClassLines,
    );
  }
  const fullContent = [
    headerBlock,
    "",
    "## 核心摘要",
    summaryText,
    "",
    content,
    "",
    ...appendixParts,
  ].join("\n");

  const period = kind === "weekly" ? `${sessionDate} 当周` : sessionDate;
  const title =
    kind === "daily"
      ? `${sessionDate} 每日投资报告（盘后）`
      : kind === "premarket"
        ? `${sessionDate} 盘前分析报告`
        : `${period} 每周投资报告`;
  const kindLabel = kind === "daily" ? "日报" : kind === "premarket" ? "盘前报告" : "周报";
  const inserted = await db
    .insert(schema.reports)
    .values({ kind, period, title, content: fullContent })
    .returning({ id: schema.reports.id });
  await logRun(
    db,
    "report",
    "ok",
    degradedReason
      ? `生成${kindLabel}（降级事实汇总）：${title}；AI 失败原因：${degradedReason}`
      : `生成${kindLabel}：${title}`,
    started,
  );
  ctx.invalidateQueries();
  return { id: inserted[0]?.id ?? 0, title };
}

// ---------- 定时刷新（盘后全量） ----------

async function scheduledRefreshInternal(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  await ensureSeeded(db);
  const started = new Date();
  const parts: string[] = [];
  // 会话日期守卫（确定性，P0）：本任务在北京时间 05:30 运行，对应美东
  // 前一日 16:30（收盘后 30 分钟），会话日期 = 运行时刻的美东日期。
  // 会话日期非交易日时只写这一条「休市跳过」运行记录：不刷新行情/资讯、
  // 不生成任何报告，绝不提前生成下一个交易日的盘前/盘后报告。
  const status = marketStatusNow();
  const sessionDate = status.todayET;
  if (!status.isTradingDay) {
    const detail = status.holidayName
      ? `休市跳过：美东 ${sessionDate} 休市（${status.holidayName}），未刷新行情/资讯、未生成报告`
      : `休市跳过：美东 ${sessionDate} 为周末非交易日，未刷新行情/资讯、未生成报告`;
    await logRun(db, "full", "ok", detail, started);
    ctx.invalidateQueries();
    return { detail };
  }
  if (status.earlyClose) {
    parts.push(`今日美东提前收盘（13:00 ET，${status.earlyCloseNote ?? ""}）`);
  }
  try {
    const m = await refreshMarketInternal(ctx, true);
    parts.push(`行情更新 ${m.updated} 个标的，新增预警 ${m.newAlerts} 条`);
  } catch (e) {
    parts.push(`行情失败：${e instanceof Error ? e.message.slice(0, 100) : "未知错误"}`);
  }
  try {
    const n = await refreshNewsInternal(ctx);
    parts.push(`新闻 +${n.newsAdded}，财报 +${n.earningsAdded}`);
  } catch (e) {
    parts.push(`新闻失败：${e instanceof Error ? e.message.slice(0, 100) : "未知错误"}`);
  }
  // 收盘状态事件（P3）：对每个仍处于触发等级的状态键，为其最新 active
  // 预警补记一条当日收盘状态快照（首次触发时间/峰值/当前值/状态），
  // dedup 保证同一状态键同一会话日期只记一条。
  try {
    const states = await db.select().from(schema.alertState);
    let closeEvents = 0;
    for (const st of states) {
      if (st.firedLevel <= 0) continue;
      const rows = await db
        .select()
        .from(schema.alerts)
        .where(eq(schema.alerts.stateKey, st.key))
        .orderBy(desc(schema.alerts.id))
        .limit(1);
      const a = rows[0];
      if (!a || a.status !== "active" || a.eventType === "recovery") continue;
      const res = await db
        .insert(schema.alerts)
        .values({
          dedupKey: `close:${st.key}:${sessionDate}`,
          symbol: a.symbol,
          kind: a.kind,
          level: a.level,
          title: `【收盘状态】${a.title}`,
          detail: `会话日期 ${sessionDate} 收盘状态：仍处于触发中。首次触发：${a.firstTriggeredAt ? fmtBJ(a.firstTriggeredAt) : "—"}（北京时间）；峰值：${a.peakValue != null ? a.peakValue.toFixed(2) : "不可用"}；当前值：${a.currentValue != null ? a.currentValue.toFixed(2) : "不可用"}；处理状态：触发中。`,
          eventType: "close",
          status: "active",
          stateKey: st.key,
          firstTriggeredAt: a.firstTriggeredAt,
          peakValue: a.peakValue,
          currentValue: a.currentValue,
        })
        .onConflictDoNothing()
        .returning({ id: schema.alerts.id });
      closeEvents += res.length;
    }
    if (closeEvents > 0) parts.push(`收盘状态事件 +${closeEvents}`);
  } catch (e) {
    parts.push(`收盘状态记录失败：${e instanceof Error ? e.message.slice(0, 80) : "未知错误"}`);
  }
  try {
    const r = await generateReportInternal(ctx, "daily", { scheduled: true });
    parts.push(r.id > 0 ? `日报已生成（#${r.id}）` : r.title);
    if (etWeekday() === "Fri") {
      const w = await generateReportInternal(ctx, "weekly", { scheduled: true });
      parts.push(`周报已生成（#${w.id}）`);
    }
  } catch (e) {
    parts.push(`报告失败：${e instanceof Error ? e.message.slice(0, 100) : "未知错误"}`);
  }
  await logRun(db, "full", "ok", parts.join("；"), started);
  ctx.invalidateQueries();
  return { detail: parts.join("；") };
}

// ---------- 响应结构 ----------

const nullableNum = z.number().nullable();

const stockRowSchema = z.object({
  symbol: z.string(),
  name: z.string(),
  grp: z.string(),
  price: nullableNum,
  change: nullableNum,
  changePct: nullableNum,
  dayHigh: nullableNum,
  dayLow: nullableNum,
  week52High: nullableNum,
  week52Low: nullableNum,
  week52HighDate: z.string().nullable(),
  week52LowDate: z.string().nullable(),
  marketCap: nullableNum,
  beta: nullableNum,
  marketStatus: z.string().nullable(),
  asOf: z.string().nullable(),
  currency: z.string(),
  delayLabel: z.string(),
  quoteSession: z.string().nullable(),
  pe: nullableNum,
  forwardPe: nullableNum,
  pePercentile: nullableNum,
  dd52: nullableNum,
  dd252: nullableNum,
  dd20: nullableNum,
  dd60: nullableNum,
  support: nullableNum,
  resistance: nullableNum,
  ma20: nullableNum,
  ma50: nullableNum,
  ma200: nullableNum,
  rsi14: nullableNum,
  tier: z.number(),
  spark: z.array(z.number()),
});

const dashboardResponse = z.object({
  stocks: z.array(stockRowSchema),
  market: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      value: nullableNum,
      changePct: nullableNum,
      asOf: z.string().nullable(),
      source: z.string(),
      note: z.string().nullable(),
      fetchedAt: z.string().nullable(),
      lastAttemptAt: z.string().nullable(),
    }),
  ),
  calendar: z.object({
    phase: z.string(),
    phaseLabel: z.string(),
    isTradingDay: z.boolean(),
    todayET: z.string(),
    holidayName: z.string().nullable(),
    earlyClose: z.boolean(),
    earlyCloseNote: z.string().nullable(),
    closeTimeET: z.string(),
    isDST: z.boolean(),
    dstLabel: z.string(),
    beijingSession: z.string(),
    lastTradingDay: z.string(),
    lastClosedTradingDay: z.string(),
    nextTradingDay: z.string(),
    dst2026: z.string(),
    dst2027: z.string(),
  }),
  positions: z.array(
    z.object({
      id: z.number(),
      symbol: z.string(),
      shares: z.number(),
      cost: z.number(),
      horizon: z.string(),
      note: z.string(),
      peakPrice: nullableNum,
      price: nullableNum,
      marketValue: nullableNum,
      pnl: nullableNum,
      pnlPct: nullableNum,
      weightPct: nullableNum,
      ddFromPeak: nullableNum,
      quoteAsOf: z.string().nullable(),
      createdAt: z.string(),
    }),
  ),
  rules: z.object({
    movePct: z.number(),
    indexDropPct: z.number(),
    vixLevels: z.string(),
    ddWatchPct: z.number(),
  }),
  alerts: z.array(
    z.object({
      id: z.number(),
      symbol: z.string().nullable(),
      kind: z.string(),
      level: z.string(),
      title: z.string(),
      detail: z.string(),
      tradeDate: z.string().nullable(),
      eventType: z.string(),
      status: z.string(),
      firstTriggeredAt: z.string().nullable(),
      peakValue: nullableNum,
      currentValue: nullableNum,
      createdAt: z.string(),
    }),
  ),
  news: z.array(
    z.object({
      id: z.number(),
      title: z.string(),
      url: z.string(),
      source: z.string(),
      publishedAt: z.string().nullable(),
      symbols: z.string(),
      fetchedAt: z.string(),
    }),
  ),
  earnings: z.array(
    z.object({
      id: z.number(),
      symbol: z.string(),
      reportDate: z.string(),
      timing: z.string().nullable(),
      epsEst: z.string().nullable(),
      source: z.string().nullable(),
      note: z.string(),
    }),
  ),
  reports: z.array(
    z.object({
      id: z.number(),
      kind: z.string(),
      period: z.string(),
      title: z.string(),
      createdAt: z.string(),
    }),
  ),
  runs: z.array(
    z.object({
      id: z.number(),
      kind: z.string(),
      status: z.string(),
      detail: z.string(),
      startedAt: z.string(),
      finishedAt: z.string(),
      durationMs: z.number().nullable(),
    }),
  ),
  lastMarketUpdate: z.string().nullable(),
});

const systemStatusResponse = z.object({
  tasks: z.array(
    z.object({
      name: z.string(),
      owner: z.string(),
      schedule: z.string(),
      source: z.string(),
      lastSuccessAt: z.string().nullable(),
      lastRunAt: z.string().nullable(),
      nextRunAt: z.string().nullable(),
      lastDurationMs: z.number().nullable(),
      lastStatus: z.string().nullable(),
      lastDetail: z.string().nullable(),
    }),
  ),
  runs: z.array(
    z.object({
      id: z.number(),
      kind: z.string(),
      status: z.string(),
      detail: z.string(),
      startedAt: z.string(),
      finishedAt: z.string(),
      durationMs: z.number().nullable(),
    }),
  ),
  dataStatus: z.array(
    z.object({
      name: z.string(),
      source: z.string(),
      quoteAsOf: z.string().nullable(),
      fetchedAt: z.string().nullable(),
      lastAttemptAt: z.string().nullable(),
      state: z.string(),
    }),
  ),
  counts: z.object({
    watchlist: z.number(),
    bars: z.number(),
    alerts: z.number(),
    reports: z.number(),
    news: z.number(),
    earnings: z.number(),
    judgments: z.number(),
    fundamentals: z.number(),
  }),
  upcomingCalendar: z.array(
    z.object({ date: z.string(), label: z.string(), type: z.string() }),
  ),
});

const evolutionResponse = z.object({
  version: z.string(),
  versionNote: z.string(),
  health: z.array(
    z.object({
      name: z.string(),
      state: z.string(),
      lastSuccessAt: z.string().nullable(),
      lastAttemptAt: z.string().nullable(),
      source: z.string(),
    }),
  ),
  items: z.array(
    z.object({
      code: z.string(),
      title: z.string(),
      status: z.string(),
      priority: z.string(),
      impact: z.string(),
      evidence: z.string(),
      plan: z.string(),
      acceptance: z.string(),
      result: z.string(),
      discoveredAt: z.string(),
    }),
  ),
  changelog: z.array(
    z.object({ version: z.string(), date: z.string(), changes: z.array(z.string()) }),
  ),
  testResults: z.array(
    z.object({ name: z.string(), result: z.string(), note: z.string() }),
  ),
  nextPlan: z.array(z.string()),
  qualityLogs: z.array(
    z.object({ detail: z.string(), finishedAt: z.string() }),
  ),
});

type DashboardOut = z.infer<typeof dashboardResponse>;

// ---------- Actions ----------

export const Actions = {
  // 投资计划 / 风险信号 / 邮件队列（Codex 首版合并）：行情与会话信息由本
  // 文件的确定性交易日历与行情通道提供；邮件只入队，发送由主助手执行。
  ...createInvestmentActions({
    sessionAt(time) {
      const calendar = marketStatusNow(time);
      return {
        date: calendar.todayET,
        phase: calendar.phase,
        previousTradingDay: prevTradingDay(calendar.todayET),
        lastClosedTradingDay: calendar.lastClosedTradingDay,
        minutesET: etClock(time).minutes,
      };
    },
    quote: (ctx, symbol) => fetchTicker(ctx, symbol, { timeout_secs: 12 }),
  }),
  getDashboard: defineAction({
    description: "读取监控中心全部数据：行情、指标、市场风险、持仓、预警、新闻、财报、报告与刷新记录。",
    request: z.object({}),
    response: dashboardResponse,
    async handler(ctx): Promise<DashboardOut> {
      const db = ctx.db<typeof schema>();
      await ensureSeeded(db);
      const watch = await db.select().from(schema.watchlist).orderBy(asc(schema.watchlist.id));
      const quoteRows = await db.select().from(schema.quotes);
      const indRows = await db.select().from(schema.indicators);
      // 只展示通过证据校验的报价（observedAtMs 非空）；指标行须与报价的
      // 观测时间一致才采用，避免新旧两批数据混排。
      const qMap = new Map(quoteRows.filter((q) => q.observedAtMs != null).map((q) => [q.symbol, q]));
      const iMap = new Map(indRows.map((i) => [i.symbol, i]));

      const bars = await db
        .select()
        .from(schema.dailyBars)
        .where(isNotNull(schema.dailyBars.verifiedAtMs))
        .orderBy(asc(schema.dailyBars.date));
      const sparkMap = new Map<string, number[]>();
      for (const b of bars) {
        const arr = sparkMap.get(b.symbol) ?? [];
        arr.push(b.close);
        sparkMap.set(b.symbol, arr);
      }

      const fundRows = await db.select().from(schema.fundamentals);
      const fundMap = new Map(fundRows.map((f) => [f.symbol, f]));
      const stocks = watch.map((w) => {
        const q = qMap.get(w.symbol);
        const savedInd = iMap.get(w.symbol);
        const ind = q?.observedAtMs != null && savedInd?.quoteObservedAtMs === q.observedAtMs ? savedInd : undefined;
        const f = fundMap.get(w.symbol);
        const fresh = quoteFreshness(q?.asOf ?? null);
        const sparkAll = sparkMap.get(w.symbol) ?? [];
        return {
          symbol: w.symbol,
          name: q?.name || w.name || w.symbol,
          grp: w.grp,
          price: q?.price ?? null,
          change: q?.change ?? null,
          changePct: q?.changePct ?? null,
          dayHigh: q?.dayHigh ?? null,
          dayLow: q?.dayLow ?? null,
          week52High: q?.week52High ?? null,
          week52Low: q?.week52Low ?? null,
          week52HighDate: q?.week52HighDate ?? null,
          week52LowDate: q?.week52LowDate ?? null,
          marketCap: q?.marketCap ?? null,
          beta: q?.beta ?? null,
          marketStatus: q?.marketStatus ?? null,
          asOf: q?.asOf ?? null,
          currency: "USD",
          delayLabel: fresh.delay,
          quoteSession: fresh.session,
          pe: f?.pe ?? null,
          forwardPe: f?.forwardPe ?? null,
          pePercentile: f?.pePercentile ?? null,
          dd52: ind?.dd52 ?? null,
          dd252: ind?.dd252 ?? null,
          dd20: ind?.dd20 ?? null,
          dd60: ind?.dd60 ?? null,
          support: ind?.support ?? null,
          resistance: ind?.resistance ?? null,
          ma20: ind?.ma20 ?? null,
          ma50: ind?.ma50 ?? null,
          ma200: ind?.ma200 ?? null,
          rsi14: ind?.rsi14 ?? null,
          tier: ind?.tier ?? 0,
          spark: sparkAll.slice(-30),
        };
      });

      const miRows = await db.select().from(schema.marketIndicators);
      const miMap = new Map(miRows.map((m) => [m.key, m]));
      const market = MARKET_KEYS.map((key) => {
        const m = miMap.get(key);
        return {
          key,
          label: m?.label ?? key,
          value: m?.value ?? null,
          changePct: m?.changePct ?? null,
          asOf: m?.asOf ?? null,
          source: m?.source ?? "",
          note: m?.note ?? null,
          fetchedAt: m?.fetchedAt ? m.fetchedAt.toISOString() : null,
          lastAttemptAt: m?.lastAttemptAt ? m.lastAttemptAt.toISOString() : null,
        };
      });

      const cal = marketStatusNow();
      const d26 = dstRangeET(2026);
      const d27 = dstRangeET(2027);
      const calendar = {
        phase: cal.phase,
        phaseLabel: cal.phaseLabel,
        isTradingDay: cal.isTradingDay,
        todayET: cal.todayET,
        holidayName: cal.holidayName,
        earlyClose: cal.earlyClose,
        earlyCloseNote: cal.earlyCloseNote,
        closeTimeET: cal.closeTimeET,
        isDST: cal.isDST,
        dstLabel: cal.dstLabel,
        beijingSession: cal.beijingSession,
        lastTradingDay: cal.lastTradingDay,
        lastClosedTradingDay: cal.lastClosedTradingDay,
        nextTradingDay: cal.nextTradingDay,
        dst2026: `${d26.start} – ${d26.end}`,
        dst2027: `${d27.start} – ${d27.end}`,
      };

      const posRows = await db.select().from(schema.positions).orderBy(asc(schema.positions.id));
      let totalValue = 0;
      const posComputed = posRows.map((p) => {
        const q = qMap.get(p.symbol);
        const price = q?.price ?? null;
        const marketValue = price != null ? price * p.shares : null;
        if (marketValue != null) totalValue += marketValue;
        return { p, price, marketValue };
      });
      const positions = posComputed.map(({ p, price, marketValue }) => {
        const costTotal = p.cost * p.shares;
        const pnl = marketValue != null ? marketValue - costTotal : null;
        return {
          id: p.id,
          symbol: p.symbol,
          shares: p.shares,
          cost: p.cost,
          horizon: p.horizon,
          note: p.note,
          peakPrice: p.peakPrice ?? null,
          price,
          marketValue,
          pnl,
          pnlPct: pnl != null && costTotal > 0 ? (pnl / costTotal) * 100 : null,
          weightPct: marketValue != null && totalValue > 0 ? (marketValue / totalValue) * 100 : null,
          ddFromPeak:
            p.peakPrice != null && p.peakPrice > 0 && price != null
              ? ((p.peakPrice - price) / p.peakPrice) * 100
              : null,
          quoteAsOf: qMap.get(p.symbol)?.asOf ?? null,
          createdAt: p.createdAt.toISOString(),
        };
      });

      const rulesRows = await db.select().from(schema.rules).limit(1);
      const rulesRow = rulesRows[0];
      const alertRows = await db.select().from(schema.alerts).orderBy(desc(schema.alerts.id)).limit(50);
      const newsRows = await db.select().from(schema.news).orderBy(desc(schema.news.id)).limit(40);
      const earnRows = await db.select().from(schema.earnings).where(gte(schema.earnings.reportDate, cal.todayET)).orderBy(asc(schema.earnings.reportDate)).limit(80);
      const reportRows = await db.select().from(schema.reports).orderBy(desc(schema.reports.id)).limit(30);
      const runRows = await db.select().from(schema.refreshRuns).orderBy(desc(schema.refreshRuns.id)).limit(10);
      const activeSymbols = new Set([...watch, ...posRows].map((row) => row.symbol));
      const lastQuote = quoteRows.reduce<Date | null>((acc, q) => {
        if (!activeSymbols.has(q.symbol) || q.observedAtMs == null) return acc;
        if (!acc || q.updatedAt > acc) return q.updatedAt;
        return acc;
      }, null);

      return {
        stocks,
        market,
        calendar,
        positions,
        rules: {
          movePct: rulesRow?.movePct ?? 5,
          indexDropPct: rulesRow?.indexDropPct ?? 2,
          vixLevels: rulesRow?.vixLevels ?? "20,25,30,40",
          ddWatchPct: rulesRow?.ddWatchPct ?? 10,
        },
        alerts: alertRows.map((a) => ({
          id: a.id,
          symbol: a.symbol,
          kind: a.kind,
          level: a.level,
          title: a.title,
          detail: a.detail,
          tradeDate: a.dedupKey.split(":").find((part) => /^\d{4}-\d{2}-\d{2}$/.test(part)) ?? null,
          eventType: a.eventType,
          status: a.status,
          firstTriggeredAt: a.firstTriggeredAt ? a.firstTriggeredAt.toISOString() : null,
          peakValue: a.peakValue ?? null,
          currentValue: a.currentValue ?? null,
          createdAt: a.createdAt.toISOString(),
        })),
        news: newsRows.map((n) => ({
          id: n.id,
          title: n.title,
          url: n.url,
          source: n.source,
          publishedAt: n.publishedAt,
          symbols: n.symbols,
          fetchedAt: n.fetchedAt.toISOString(),
        })),
        earnings: earnRows.map((e) => ({
          id: e.id,
          symbol: e.symbol,
          reportDate: e.reportDate,
          timing: e.timing,
          epsEst: e.epsEst,
          source: e.source,
          note: e.note,
        })),
        reports: reportRows.map((r) => ({
          id: r.id,
          kind: r.kind,
          period: r.period,
          title: r.title,
          createdAt: r.createdAt.toISOString(),
        })),
        runs: runRows.map((r) => ({
          id: r.id,
          kind: r.kind,
          status: r.status,
          detail: r.detail,
          startedAt: r.startedAt.toISOString(),
          finishedAt: r.finishedAt.toISOString(),
          durationMs: r.durationMs ?? null,
        })),
        lastMarketUpdate: lastQuote ? lastQuote.toISOString() : null,
      };
    },
  }),

  refreshMarket: defineAction({
    description: "刷新全部监控标的行情与技术指标，并按监控规则评估预警（10 分钟内重复调用会跳过）。",
    request: z.object({ force: z.boolean().default(false) }),
    response: z.object({
      updated: z.number(),
      failed: z.array(z.string()),
      warnings: z.array(z.string()),
      skipped: z.boolean(),
      newAlerts: z.number(),
    }),
    async handler(ctx, args) {
      return await refreshMarketInternal(ctx, args.force);
    },
  }),

  refreshNews: defineAction({
    description: "通过网页搜索刷新重大新闻、财报日历、基本面估值与 VIX/10年期收益率/美元指数/恐惧贪婪等风险指标。四步分步独立并行执行：单步失败立即写入失败运行记录（失败步、原因、下次重试时间）并继续其余步骤，不在调用内等待重试；上次失败的步骤在下一次刷新时优先重试并在记录中标注。响应含每步成功/失败、耗时与落库条数汇总。",
    request: z.object({}),
    response: z.object({
      newsAdded: z.number(),
      earningsAdded: z.number(),
      errors: z.array(z.string()),
      steps: z.array(
        z.object({
          step: z.string(),
          ok: z.boolean(),
          detail: z.string(),
          durationMs: z.number(),
          count: z.number().nullable(),
          retry: z.boolean(),
        }),
      ),
    }),
    async handler(ctx) {
      return await refreshNewsInternal(ctx);
    },
  }),

  generateReport: defineAction({
    description: "基于已存储的真实行情、新闻与持仓数据生成一份简体中文盘前报告、日报或周报并存入历史；会话日期由确定性交易日历决定，今日休市时以最近交易日为会话日期并在报告头标注，绝不生成下一交易日的报告（定时路径休市时只写跳过记录）。",
    request: z.object({ kind: z.enum(["daily", "weekly", "premarket"]) }),
    response: z.object({ id: z.number(), title: z.string() }),
    async handler(ctx, args) {
      return await generateReportInternal(ctx, args.kind);
    },
  }),

  scheduledRefresh: defineAction({
    description: "盘后全量刷新：行情与指标、新闻与财报、生成日报（美东周五另生成周报），供定时任务调用。",
    request: z.object({}),
    response: z.object({ detail: z.string() }),
    async handler(ctx) {
      return await scheduledRefreshInternal(ctx);
    },
  }),

  getSystemStatus: defineAction({
    description: "读取系统运行状态：后台任务清单（Space 定时刷新 + 主助手 4 个任务）的频率/上次成功/下次计划/耗时/失败原因、执行记录、数据来源与更新时间、未来交易日历。",
    request: z.object({}),
    response: systemStatusResponse,
    async handler(ctx): Promise<z.infer<typeof systemStatusResponse>> {
      const db = ctx.db<typeof schema>();
      await ensureSeeded(db);
      const runRows = await db
        .select()
        .from(schema.refreshRuns)
        .orderBy(desc(schema.refreshRuns.id))
        .limit(30);
      const byKind = (kinds: string[]) => runRows.filter((r) => kinds.includes(r.kind));
      const lastOk = (rows: typeof runRows) => rows.find((r) => r.status === "ok") ?? null;
      const bjTime = (hour: number, minute: number, from = new Date()): Date => {
        // 北京时间（UTC+8，无夏令时）下一次 hour:minute
        const bjNow = new Date(from.getTime() + 8 * 3600 * 1000);
        const cand = new Date(
          Date.UTC(bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate(), hour - 8, minute),
        );
        if (cand.getTime() <= from.getTime()) cand.setUTCDate(cand.getUTCDate() + 1);
        return cand;
      };
      const nextSaturday6 = (from = new Date()): Date => {
        const d = bjTime(6, 0, from);
        // bjTime 返回未来某天 06:00（北京时间）；向前滚动到周六
        for (let i = 0; i < 8; i++) {
          const bj = new Date(d.getTime() + 8 * 3600 * 1000);
          if (bj.getUTCDay() === 6 && d.getTime() > from.getTime()) return d;
          d.setUTCDate(d.getUTCDate() + 1);
        }
        return d;
      };
      const taskOf = (
        name: string,
        owner: string,
        schedule: string,
        source: string,
        kinds: string[],
        nextRunAt: Date | null,
      ) => {
        const rows = byKind(kinds);
        const last = rows[0] ?? null;
        const ok = lastOk(rows);
        return {
          name,
          owner,
          schedule,
          source,
          lastSuccessAt: ok ? ok.finishedAt.toISOString() : null,
          lastRunAt: last ? last.finishedAt.toISOString() : null,
          nextRunAt: nextRunAt ? nextRunAt.toISOString() : null,
          lastDurationMs: last?.durationMs ?? null,
          lastStatus: last?.status ?? null,
          lastDetail: last?.detail ?? null,
        };
      };
      const tasks = [
        taskOf(
          "盘后全量刷新（行情+资讯+日报）",
          "本 Space 定时任务",
          "每日 05:30（北京时间，冬令时盘后；夏令时为 04:30）",
          "平台行情通道 + 公开来源提炼",
          ["full"],
          bjTime(5, 30),
        ),
        taskOf("行情刷新", "本 Space（页面/手动触发）", "手动或页面打开时补刷", "平台行情通道（结构化）", ["market"], null),
        taskOf("资讯刷新（新闻/财报/市场指标）", "本 Space（页面/手动触发）", "手动触发", "公开网页搜索提炼", ["news"], null),
        taskOf("报告生成", "本 Space", "盘后全量刷新内含；也可手动生成", "已存储数据 + AI 撰写（失败降级事实汇总）", ["report"], null),
        {
          name: "盘前分析",
          owner: "Muse 主助手后台任务",
          schedule: "每个美股交易日 22:00（北京时间，冬令时）",
          source: "主助手任务系统（执行记录不在本 Space 数据库内）",
          lastSuccessAt: null,
          lastRunAt: null,
          nextRunAt: bjTime(22, 0).toISOString(),
          lastDurationMs: null,
          lastStatus: null,
          lastDetail: "由主助手调度并推送到聊天；本页仅列计划时间，执行明细见主助手任务记录。",
        },
        {
          name: "盘后分析",
          owner: "Muse 主助手后台任务",
          schedule: "每个美股交易日 05:30（北京时间，冬令时）",
          source: "主助手任务系统（执行记录不在本 Space 数据库内）",
          lastSuccessAt: null,
          lastRunAt: null,
          nextRunAt: bjTime(5, 30).toISOString(),
          lastDurationMs: null,
          lastStatus: null,
          lastDetail: "由主助手调度并推送到聊天；本页仅列计划时间，执行明细见主助手任务记录。",
        },
        {
          name: "盘中监控检查",
          owner: "Muse 主助手后台任务",
          schedule: "盘中每 30 分钟",
          source: "主助手任务系统（执行记录不在本 Space 数据库内）",
          lastSuccessAt: null,
          lastRunAt: null,
          nextRunAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          lastDurationMs: null,
          lastStatus: null,
          lastDetail: "由主助手调度；无重要变化时不推送。本页仅列计划，执行明细见主助手任务记录。",
        },
        {
          name: "每周深度分析（周报）",
          owner: "Muse 主助手后台任务",
          schedule: "每周六 06:00（北京时间）",
          source: "主助手任务系统（执行记录不在本 Space 数据库内）",
          lastSuccessAt: null,
          lastRunAt: null,
          nextRunAt: nextSaturday6().toISOString(),
          lastDurationMs: null,
          lastStatus: null,
          lastDetail: "由主助手调度并推送到聊天；本页仅列计划时间，执行明细见主助手任务记录。",
        },
      ];

      const quoteRows = await db.select().from(schema.quotes);
      const lastQuoteFetch = quoteRows.reduce<Date | null>((acc, q) => (!acc || q.updatedAt > acc ? q.updatedAt : acc), null);
      const lastQuoteAsOf = quoteRows.reduce<string | null>((acc, q) => (q.asOf && (!acc || q.asOf > acc) ? q.asOf : acc), null);
      const miRows = await db.select().from(schema.marketIndicators);
      const dataStatus = [
        {
          name: "个股/ETF 行情与日线",
          source: "平台行情通道（结构化报价 + 日K）",
          quoteAsOf: lastQuoteAsOf,
          fetchedAt: lastQuoteFetch ? lastQuoteFetch.toISOString() : null,
          lastAttemptAt: lastQuoteFetch ? lastQuoteFetch.toISOString() : null,
          state: lastQuoteFetch ? "已获取" : "尚未刷新",
        },
        ...miRows.map((m) => ({
          name: m.label,
          source: m.source || "尚未刷新",
          quoteAsOf: m.asOf,
          fetchedAt: m.fetchedAt ? m.fetchedAt.toISOString() : null,
          lastAttemptAt: m.lastAttemptAt ? m.lastAttemptAt.toISOString() : null,
          state: m.value != null ? `当前值 ${m.key === "TNX10Y" ? `${m.value.toFixed(2)}%` : m.value}` : "不可用",
        })),
      ];

      const watch = await db.select({ id: schema.watchlist.id }).from(schema.watchlist);
      const bars = await db.select({ id: schema.dailyBars.id }).from(schema.dailyBars);
      const alertRows = await db.select({ id: schema.alerts.id }).from(schema.alerts);
      const reportRows = await db.select({ id: schema.reports.id }).from(schema.reports);
      const newsRows = await db.select({ id: schema.news.id }).from(schema.news);
      const earnRows = await db.select({ id: schema.earnings.id }).from(schema.earnings);
      const judgmentRows = await db.select({ id: schema.judgments.id }).from(schema.judgments);
      const fundRows = await db.select({ symbol: schema.fundamentals.symbol }).from(schema.fundamentals);

      const today = etDate();
      const upcomingCalendar: { date: string; label: string; type: string }[] = [];
      for (let i = 0; i <= 370 && upcomingCalendar.length < 14; i++) {
        const d = shiftDate(today, i);
        if (NYSE_HOLIDAYS[d]) upcomingCalendar.push({ date: d, label: NYSE_HOLIDAYS[d] as string, type: "休市" });
        else if (NYSE_EARLY_CLOSE[d]) upcomingCalendar.push({ date: d, label: NYSE_EARLY_CLOSE[d] as string, type: "提前收盘 13:00 ET" });
      }

      return {
        tasks,
        runs: runRows.slice(0, 20).map((r) => ({
          id: r.id,
          kind: r.kind,
          status: r.status,
          detail: r.detail,
          startedAt: r.startedAt.toISOString(),
          finishedAt: r.finishedAt.toISOString(),
          durationMs: r.durationMs ?? null,
        })),
        dataStatus,
        counts: {
          watchlist: watch.length,
          bars: bars.length,
          alerts: alertRows.length,
          reports: reportRows.length,
          news: newsRows.length,
          earnings: earnRows.length,
          judgments: judgmentRows.length,
          fundamentals: fundRows.length,
        },
        upcomingCalendar,
      };
    },
  }),

  getEvolution: defineAction({
    description: "读取系统演进信息：当前版本、各数据源健康状态（来自真实运行记录）、改进任务池（evolution_items 表）、变更日志、测试结果与下一阶段计划。",
    request: z.object({}),
    response: evolutionResponse,
    async handler(ctx): Promise<z.infer<typeof evolutionResponse>> {
      const db = ctx.db<typeof schema>();
      await ensureSeeded(db);
      await ensureEvolution(db);
      const items = await db.select().from(schema.evolutionItems).orderBy(asc(schema.evolutionItems.code));

      // 健康状态全部来自真实运行数据：行情更新时间、市场指标获取/尝试
      // 时间、各 kind 最近一次成功与最近一次执行记录，不估算。
      const quoteRows = await db.select().from(schema.quotes);
      const lastQuoteFetch = quoteRows.reduce<Date | null>((acc, q) => (!acc || q.updatedAt > acc ? q.updatedAt : acc), null);
      const miRows = await db.select().from(schema.marketIndicators);
      const runRows = await db.select().from(schema.refreshRuns).orderBy(desc(schema.refreshRuns.id)).limit(60);
      const lastOkOf = (kinds: string[]) => runRows.find((r) => kinds.includes(r.kind) && r.status === "ok") ?? null;
      const lastOf = (kinds: string[]) => runRows.find((r) => kinds.includes(r.kind)) ?? null;
      const miFetched = miRows.reduce<Date | null>((acc, m) => (m.fetchedAt && (!acc || m.fetchedAt > acc) ? m.fetchedAt : acc), null);
      const miAttempt = miRows.reduce<Date | null>((acc, m) => (m.lastAttemptAt && (!acc || m.lastAttemptAt > acc) ? m.lastAttemptAt : acc), null);
      const miAvailable = miRows.filter((m) => m.value != null).length;
      const newsOk = lastOkOf(["news"]);
      const newsLast = lastOf(["news"]);
      const reportOk = lastOkOf(["report", "full"]);
      const qualityRows = runRows.filter((r) => r.kind === "quality").slice(0, 8);
      const health = [
        {
          name: "个股/ETF 行情与日线",
          state: lastQuoteFetch ? `正常（${quoteRows.length} 个标的有行情快照）` : "尚未刷新",
          lastSuccessAt: lastQuoteFetch ? lastQuoteFetch.toISOString() : null,
          lastAttemptAt: lastQuoteFetch ? lastQuoteFetch.toISOString() : null,
          source: "平台行情通道（结构化报价 + 日K）",
        },
        {
          name: "市场风险指标（指数/VIX/10Y/DXY/恐惧贪婪）",
          state: `已取得 ${miAvailable}/${miRows.length} 项；不可用项保持「不可用」标注（见 IMP-006）`,
          lastSuccessAt: miFetched ? miFetched.toISOString() : null,
          lastAttemptAt: miAttempt ? miAttempt.toISOString() : null,
          source: "公开来源定向搜索提炼（指数收盘口径，涨跌幅经点位与前收验算）",
        },
        {
          name: "资讯刷新（新闻/财报/基本面/市场指标四步）",
          state: newsLast ? (newsLast.status === "ok" ? "最近一次执行成功（分步结果见运行记录）" : `最近一次执行异常：${newsLast.detail.slice(0, 80)}`) : "尚未执行",
          lastSuccessAt: newsOk ? newsOk.finishedAt.toISOString() : null,
          lastAttemptAt: newsLast ? newsLast.finishedAt.toISOString() : null,
          source: "公开网页搜索 + 模型提炼；基本面数值经确定性校验（IMP-002）",
        },
        {
          name: "报告生成（日报/盘前/周报）",
          state: reportOk ? "最近一次生成成功" : "尚无成功记录",
          lastSuccessAt: reportOk ? reportOk.finishedAt.toISOString() : null,
          lastAttemptAt: lastOf(["report", "full"])?.finishedAt.toISOString() ?? null,
          source: "已存储数据 + AI 撰写（失败自动降级为事实汇总并注明原因）",
        },
        {
          name: "数据质量校验（PE/EPS/营收）",
          state: qualityRows.length > 0 ? `已拦截并记录 ${qualityRows.length} 批可疑数值（见下方数据质量日志）` : "运行中，暂无拦截记录",
          lastSuccessAt: qualityRows[0] ? qualityRows[0].finishedAt.toISOString() : null,
          lastAttemptAt: qualityRows[0] ? qualityRows[0].finishedAt.toISOString() : null,
          source: "确定性代码校验（期间/区间/交叉验算/变化幅度），非模型判断",
        },
      ];

      return {
        version: "v10 · IMP-014 判断跟踪修复（2026-11-28）",
        versionNote: "修复判断跟踪 1/5/20 日表现始终为空（IMP-014）：日线 history 通道滞后一个交易日，已收盘交易日改由已校验报价快照补写当日 bar；表现计算改按交易日历定位窗口日期并按日期精确查 bar，未到期注明到期日；更新失败写运行记录留痕，不再静默跳过。v9 的「投资信号」导航修复与 v4–v8 全部能力保留。",
        health,
        items: items.map((i) => ({
          code: i.code,
          title: i.title,
          status: i.status,
          priority: i.priority,
          impact: i.impact,
          evidence: i.evidence,
          plan: i.plan,
          acceptance: i.acceptance,
          result: i.result,
          discoveredAt: i.discoveredAt,
        })),
        changelog: [
          {
            version: "v10",
            date: "2026-11-28",
            changes: [
              "IMP-014：判断跟踪表现修复——refreshSymbol 对已收盘但 history 尚未送达的交易日，用已校验报价快照补写当日收盘 bar（盘中绝不补写）；updateJudgmentPerformance 改按 NYSE 交易日历逐个推进定位第 1/5/20 个交易日（跳过感恩节等休市日）、按日期精确查 bar，缺 bar 保持空值不错位",
              "IMP-014：判断表现更新失败写 kind=judgments 的 error 运行记录并在下次刷新自动重试，新回填写 ok 记录；getJudgments 返回未到期窗口的到期日，判断跟踪页显示「—（MM-DD 到期）」",
              "演进任务池补种 IMP-013（23×5 延长交易适配，待办）与 IMP-014（已部署）",
            ],
          },
          {
            version: "v9",
            date: "2026-11-27",
            changes: [
              "「投资信号」页导航修复：底部导航增为五页签并新增一级页签「投资信号」，设置菜单同步新增该项（此前页面存在但无一级入口）",
            ],
          },
          {
            version: "v8",
            date: "2026-11-27",
            changes: [
              "合入 Codex 首版：新增投资计划、重大风险信号与可追踪邮件队列（10 个投资 Action），新增「投资信号」页签（支持 ?view=investing 深链）",
              "行情证据校验模块（market-evidence）：报价须代码精确匹配、仅美元、时效合格才采用；日线冲突版本整日剔除；quotes/daily_bars/indicators 新增观测/验证时间列，存量数据迁移时回填",
              "监测心跳模块（investment-health）：价格/停牌/SEC/邮件四类任务心跳与失联提示",
              "界面精简：底部导航 + 首页/自选/持仓/报告四主入口，其余功能收进设置菜单；判断跟踪与系统演进页保留",
              "removeSymbol 改为仅取消关注（保留行情与日线历史，持仓监测不受影响）；refreshMarket 新增 warnings（日线待核对）汇总",
            ],
          },
          {
            version: "v7",
            date: "2026-11-27",
            changes: [
              "IMP-003 跟进修复：refreshNews 取消调用内 60 秒等待重试，单次 120 秒内返回分步汇总；失败步骤记录原因与下次重试时间，下次刷新优先重试",
            ],
          },
          {
            version: "v6",
            date: "2026-11-27",
            changes: [
              "IMP-001：QQQM/VOO 分组修正为核心；addSymbol 默认分组按用户清单判定",
              "IMP-002：基本面落库前确定性校验（期间标注、PE≈价格/EPS(TTM) 验算、变化幅度、合理区间），未通过写不可用并记数据质量日志",
              "IMP-003：资讯刷新四步独立执行、单步失败自动重试一次（间隔 60 秒）、分步运行记录",
              "IMP-004：回撤预警标题数值与当前指标偏差 >0.5 个百分点时自动校正并留痕",
              "IMP-005：新增 evolution_items 任务池与「系统演进」页",
            ],
          },
          {
            version: "v5",
            date: "2026-11-26",
            changes: ["全站闪屏修复：顶栏改不透明实色、移除毛玻璃与渐变遮罩、页签定位改瞬时到位"],
          },
          {
            version: "v4",
            date: "2026-11-26",
            changes: ["行情界面重排：股票代码完整显示并加中文名、三行卡片、走势图独占一行、回撤徽章单行"],
          },
          {
            version: "v3",
            date: "2026-11-26",
            changes: [
              "P0：报告会话日期改确定性交易日历（休市只写跳过记录）；52 周窗口按日历往前 364 天；指数涨跌幅写入前验算；MU 52 周低修正为 221.69、纳指100 涨跌幅修正为 -0.64%",
              "P1：新增基本面表（PE/财报/指引）与支撑/压力参考位",
              "P2：报告关注清单（3–5 个标的七要素）与持仓四分类",
              "P3：预警生命周期（触发/收盘/恢复事件）与判断跟踪表",
              "P4：报告开头 ≤300 字核心摘要",
            ],
          },
          {
            version: "v2",
            date: "2026-11-26",
            changes: [
              "52 周高/低改由本标的日K确定性计算（不再用行情源 week_52 字段）",
              "指数与 VIX/10Y/DXY/恐惧贪婪改走定向搜索提炼并标注来源与时间",
              "预警改状态机（跨越触发、同日只留最高等级、冷却与恢复）",
              "报告 AI 失败降级为事实汇总；盘后定时刷新改 05:30 并加休市守卫",
            ],
          },
          {
            version: "v1",
            date: "2026-11-26",
            changes: ["监控中心建成：13 个标的行情与指标、回撤榜、持仓、预警、新闻/财报、日报/周报、系统状态"],
          },
        ],
        testResults: [
          {
            name: "构建与类型检查",
            result: "通过",
            note: "本轮改动（schema/迁移 0005/actions/客户端）已通过平台构建与类型检查；页面渲染以提交时的审计截图为准。",
          },
          {
            name: "分组核查（IMP-001）",
            result: "实测通过",
            note: "沙箱库 getDashboard 实测：13 个标的齐全，QQQM/VOO 分组为核心（迁移 0005 生效）；addSymbol 默认分组已按用户清单判定。正式库在提交时应用同一迁移。",
          },
          {
            name: "预警数值校正（IMP-004）",
            result: "实测通过",
            note: "沙箱库强制刷新行情后，预警 id 1 标题由「回撤 33.7%」自动校正为「回撤 33.0%」并在 detail 留校正说明；其余回撤预警标题与当前指标偏差均 ≤0.5 个百分点。",
          },
          {
            name: "资讯分步隔离（IMP-003）",
            result: "实测通过",
            note: "沙箱库实测一次 refreshNews：新闻、市场指标、基本面三步各自独立成功并写入分步运行记录，财报步耗时未拖垮其余三步；单步首次失败会先落一条含原因与重试安排的记录，再间隔 60 秒自动重试。",
          },
          {
            name: "财报/PE 校验（IMP-002）",
            result: "实测通过",
            note: "沙箱库实测：一次刷新拦截 9 项缺期间标注的 PE/EPS 并写入数据质量日志；新生成的日报中 PE 或带「期间 · 来源」标注、或明确写不可用及原因，财报营收/EPS 均带期间标注（如 TTM、季度）。",
          },
        ],
        nextPlan: [
          "每周自主改进（周六 07:00）：审查运行记录与数据质量日志，更新任务池，优先处理高价值低风险项",
          "IMP-011 结构化行情源调研：为指数/VIX/DXY 寻找结构化替代通道，从根源减少提炼不稳定",
          "IMP-006 DXY 与恐惧贪婪：尝试定向来源与双来源交叉，连续 3 次刷新验证可用性",
          "IMP-009 历史估值分位：评估自建分位序列的可行性与成本",
          "IMP-007 / IMP-008：随交易日积累判断样本与首个预警恢复事件，到期复盘",
          "IMP-010：持仓录入后核对持仓分类与回撤预警阈值表现",
          "每月深度评估：工程质量、数据质量、投资实用性与资源成本全面复查",
        ],
        qualityLogs: qualityRows.map((r) => ({
          detail: r.detail,
          finishedAt: r.finishedAt.toISOString(),
        })),
      };
    },
  }),

  testNotification: defineAction({
    description: "写入一条明确标注为【测试通知】的预警记录，用于验证后台记录与推送链路；返回记录 id 与写入时间供核对。",
    request: z.object({}),
    response: z.object({
      ok: z.literal(true),
      alertId: z.number(),
      createdAt: z.string(),
      message: z.string(),
    }),
    async handler(ctx): Promise<{ ok: true; alertId: number; createdAt: string; message: string }> {
      const db = ctx.db<typeof schema>();
      await ensureSeeded(db);
      const now = new Date();
      const stamp = new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      }).format(now);
      const inserted = await db
        .insert(schema.alerts)
        .values({
          dedupKey: `test:${now.getTime()}`,
          symbol: null,
          kind: "test",
          level: "info",
          title: "【测试通知】后台推送链路测试",
          detail: `这是一条由「发送测试通知」功能写入的测试记录（北京时间 ${stamp}）。它证明 Space 数据库写入与预警记录链路可用；聊天侧的主动推送由 Muse 主助手任务另行验证。`,
        })
        .returning({ id: schema.alerts.id });
      const row = inserted[0];
      if (!row) throw new Error("测试通知写入失败");
      ctx.invalidateQueries();
      return {
        ok: true,
        alertId: row.id,
        createdAt: now.toISOString(),
        message: `测试通知已写入预警记录 #${row.id}（北京时间 ${stamp}）`,
      };
    },
  }),

  getReport: defineAction({
    description: "按 id 读取一份已保存的日报或周报全文。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      id: z.number(),
      kind: z.string(),
      title: z.string(),
      content: z.string(),
      createdAt: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.reports).where(eq(schema.reports.id, args.id)).limit(1);
      const r = rows[0];
      if (!r) throw new Error("报告不存在");
      return { id: r.id, kind: r.kind, title: r.title, content: r.content, createdAt: r.createdAt.toISOString() };
    },
  }),

  getSymbolDetail: defineAction({
    description: "读取单个标的的近一年日线收盘序列（用于走势图）、财报、新闻与基本面估值（PE/Forward PE/历史分位/最近财报/指引/盈利预期变化）。",
    request: z.object({ symbol: z.string().min(1).max(12) }),
    response: z.object({
      symbol: z.string(),
      bars: z.array(z.object({ date: z.string(), close: z.number() })),
      earnings: z.array(
        z.object({ id: z.number(), reportDate: z.string(), timing: z.string().nullable(), epsEst: z.string().nullable() }),
      ),
      news: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          url: z.string(),
          source: z.string(),
          publishedAt: z.string().nullable(),
        }),
      ),
      fundamentals: z
        .object({
          pe: nullableNum,
          forwardPe: nullableNum,
          pePercentile: nullableNum,
          earningsSummary: z.string().nullable(),
          guidance: z.string().nullable(),
          estimateChange: z.string().nullable(),
          source: z.string(),
          asOf: z.string().nullable(),
          pePeriod: z.string().nullable(),
          peSource: z.string().nullable(),
          peValid: z.boolean(),
          peNote: z.string().nullable(),
          epsPeriod: z.string().nullable(),
          qualityNote: z.string().nullable(),
        })
        .nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const sym = args.symbol.toUpperCase();
      const bars = await db
        .select({ date: schema.dailyBars.date, close: schema.dailyBars.close })
        .from(schema.dailyBars)
        .where(and(eq(schema.dailyBars.symbol, sym), isNotNull(schema.dailyBars.verifiedAtMs)))
        .orderBy(asc(schema.dailyBars.date));
      const earns = await db
        .select()
        .from(schema.earnings)
        .where(and(eq(schema.earnings.symbol, sym), gte(schema.earnings.reportDate, etDate())))
        .orderBy(asc(schema.earnings.reportDate));
      const allNews = await db.select().from(schema.news).orderBy(desc(schema.news.id)).limit(100);
      const relNews = allNews.filter((n) => n.symbols.split(",").includes(sym)).slice(0, 10);
      const fundRows = await db
        .select()
        .from(schema.fundamentals)
        .where(eq(schema.fundamentals.symbol, sym))
        .limit(1);
      const f = fundRows[0];
      return {
        symbol: sym,
        bars,
        earnings: earns.map((e) => ({ id: e.id, reportDate: e.reportDate, timing: e.timing, epsEst: e.epsEst })),
        news: relNews.map((n) => ({
          id: n.id,
          title: n.title,
          url: n.url,
          source: n.source,
          publishedAt: n.publishedAt,
        })),
        fundamentals: f
          ? {
              pe: f.pe ?? null,
              forwardPe: f.forwardPe ?? null,
              pePercentile: f.pePercentile ?? null,
              earningsSummary: f.earningsSummary ?? null,
              guidance: f.guidance ?? null,
              estimateChange: f.estimateChange ?? null,
              source: f.source,
              asOf: f.asOf ?? null,
              pePeriod: f.pePeriod ?? null,
              peSource: f.peSource ?? null,
              peValid: f.peValid === 1,
              peNote: f.peNote ?? null,
              epsPeriod: f.epsPeriod ?? null,
              qualityNote: f.qualityNote ?? null,
            }
          : null,
      };
    },
  }),

  getJudgments: defineAction({
    description: "读取投资判断跟踪记录：历次报告关注判断与手动判断，及判断后 1/5/20 个交易日的实际涨跌幅（由日线确定性计算）。",
    request: z.object({}),
    response: z.object({
      judgments: z.array(
        z.object({
          id: z.number(),
          symbol: z.string(),
          content: z.string(),
          basisPrice: nullableNum,
          basisDd: nullableNum,
          judgedDate: z.string(),
          source: z.string(),
          ret1d: nullableNum,
          ret5d: nullableNum,
          ret20d: nullableNum,
          // 未到期窗口的到期交易日（美东，YYYY-MM-DD）；已填或已到期但缺
          // 当日日线时为 null（IMP-014：未到期保持空值但注明到期日）
          ret1dDue: z.string().nullable(),
          ret5dDue: z.string().nullable(),
          ret20dDue: z.string().nullable(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      await ensureSeeded(db);
      // 读取前先按交易日历重算表现；失败写 error 运行记录留痕（IMP-014），
      // 不让页面读取整体失败，已到期窗口在下次行情刷新时自动重试回填。
      try {
        await updateJudgmentPerformance(db);
      } catch (e) {
        await logRun(
          db,
          "judgments",
          "error",
          `判断跟踪表现更新失败（页面读取时触发）：${e instanceof Error ? e.message.slice(0, 200) : "未知错误"}；下次行情刷新自动重试`,
          new Date(),
        ).catch(() => {});
      }
      const rows = await db.select().from(schema.judgments).orderBy(desc(schema.judgments.id)).limit(100);
      const lastClosed = marketStatusNow().lastClosedTradingDay;
      const due = (ret: number | null, judgedDate: string, n: 1 | 5 | 20): string | null => {
        if (ret != null) return null;
        const d = tradingDayAfter(judgedDate, n);
        return d > lastClosed ? d : null;
      };
      return {
        judgments: rows.map((j) => ({
          id: j.id,
          symbol: j.symbol,
          content: j.content,
          basisPrice: j.basisPrice ?? null,
          basisDd: j.basisDd ?? null,
          judgedDate: j.judgedDate,
          source: j.source,
          ret1d: j.ret1d ?? null,
          ret5d: j.ret5d ?? null,
          ret20d: j.ret20d ?? null,
          ret1dDue: due(j.ret1d ?? null, j.judgedDate, 1),
          ret5dDue: due(j.ret5d ?? null, j.judgedDate, 5),
          ret20dDue: due(j.ret20d ?? null, j.judgedDate, 20),
          createdAt: j.createdAt.toISOString(),
        })),
      };
    },
  }),

  addJudgment: defineAction({
    description: "手动记录一条投资判断（标的、判断内容），依据价格取该标的最新收盘价，后续自动跟踪 1/5/20 日表现。",
    request: z.object({
      symbol: z.string().trim().min(1).max(10),
      content: z.string().trim().min(1).max(500),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureSeeded(db);
      const sym = args.symbol.toUpperCase();
      const q = await db.select().from(schema.quotes).where(eq(schema.quotes.symbol, sym)).limit(1);
      const ind = await db.select().from(schema.indicators).where(eq(schema.indicators.symbol, sym)).limit(1);
      const inserted = await db
        .insert(schema.judgments)
        .values({
          symbol: sym,
          content: args.content,
          basisPrice: q[0]?.price ?? null,
          basisDd: ind[0]?.dd52 ?? null,
          judgedDate: marketStatusNow().lastTradingDay,
          source: "manual",
        })
        .returning({ id: schema.judgments.id });
      ctx.invalidateQueries();
      const row = inserted[0];
      if (!row) throw new Error("记录失败");
      return { id: row.id };
    },
  }),

  addSymbol: defineAction({
    description: "把一个新的股票/ETF 代码加入监控列表（先向行情源验证代码真实存在）。",
    request: z.object({ symbol: z.string().trim().min(1).max(10) }),
    response: z.object({ symbol: z.string(), name: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureSeeded(db);
      const sym = args.symbol.toUpperCase();
      if (!/^[A-Z0-9.\-]{1,10}$/.test(sym)) throw new Error("代码格式不正确");
      const existing = await db.select().from(schema.watchlist).where(eq(schema.watchlist.symbol, sym)).limit(1);
      if (existing.length > 0) throw new Error(`${sym} 已在监控列表中`);
      const t = validatedQuote(await fetchTicker(ctx, sym, { timeout_secs: 12 }), sym, Date.now());
      if (!t) {
        throw new Error(`行情源未返回代码 ${sym} 的可信美元报价，请确认代码正确`);
      }
      // 默认分组按用户定义的清单决定：核心清单（GOOG/MSFT/QQQ/QQQM/SPY/
      // VOO）→ core，机会清单（NVDA/AMD/AVGO/AMZN/META/AAPL/MU）→
      // opportunity，其余 → custom。此前一律写 custom，导致 QQQM/VOO 被
      // 误加回「自定义」组（IMP-001）。
      const defaultGrp = DEFAULT_WATCHLIST.find((w) => w.symbol === sym)?.grp ?? "custom";
      await db.insert(schema.watchlist).values({ symbol: sym, name: t.name ?? sym, grp: defaultGrp });
      try {
        await refreshSymbol(ctx, db, sym);
      } catch {
        // 行情已验证存在，历史拉取失败不阻塞添加，后续刷新会补齐
      }
      ctx.invalidateQueries();
      return { symbol: sym, name: t.name ?? sym };
    },
  }),

  removeSymbol: defineAction({
    description: "取消关注一个标的：仅从监控列表移除，行情快照、技术指标、日线历史与持仓记录全部保留（持仓仍会被投资监测覆盖）；历史预警、新闻、财报不受影响。重新添加同一代码即可恢复关注。",
    request: z.object({ symbol: z.string().min(1).max(12) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const sym = args.symbol.toUpperCase();
      await db.delete(schema.watchlist).where(eq(schema.watchlist.symbol, sym));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addPosition: defineAction({
    description: "录入一笔持仓：代码、数量、成本价、投资周期（长期核心/短中期）与备注。",
    request: z.object({
      symbol: z.string().trim().min(1).max(10),
      shares: z.number().positive().max(100000000),
      cost: z.number().nonnegative().max(1000000),
      horizon: z.enum(["long", "trade"]),
      note: z.string().max(200).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const sym = args.symbol.toUpperCase();
      const q = await db.select().from(schema.quotes).where(and(eq(schema.quotes.symbol, sym), isNotNull(schema.quotes.observedAtMs))).limit(1);
      const inserted = await db
        .insert(schema.positions)
        .values({
          symbol: sym,
          shares: args.shares,
          cost: args.cost,
          horizon: args.horizon,
          note: args.note,
          peakPrice: q[0]?.price ?? args.cost,
        })
        .returning({ id: schema.positions.id });
      ctx.invalidateQueries();
      const row = inserted[0];
      if (!row) throw new Error("录入失败");
      return { id: row.id };
    },
  }),

  updatePosition: defineAction({
    description: "修改一笔持仓的数量、成本价、投资周期或备注。",
    request: z.object({
      id: z.number().int().positive(),
      shares: z.number().positive().max(100000000),
      cost: z.number().nonnegative().max(1000000),
      horizon: z.enum(["long", "trade"]),
      note: z.string().max(200).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.positions)
        .set({ shares: args.shares, cost: args.cost, horizon: args.horizon, note: args.note })
        .where(eq(schema.positions.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deletePosition: defineAction({
    description: "删除一笔持仓记录。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.positions).where(eq(schema.positions.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateRules: defineAction({
    description: "更新监控规则：个股异动阈值、指数下跌阈值、VIX 阈值序列、回撤关注阈值。",
    request: z.object({
      movePct: z.number().min(0.5).max(50),
      indexDropPct: z.number().min(0.2).max(20),
      vixLevels: z.string().trim().min(1).max(60),
      ddWatchPct: z.number().min(1).max(60),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await ensureSeeded(db);
      const levels = args.vixLevels
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n > 0 && n < 200);
      if (levels.length === 0) throw new Error("VIX 阈值至少填写一个有效数字");
      await db
        .update(schema.rules)
        .set({
          movePct: args.movePct,
          indexDropPct: args.indexDropPct,
          vixLevels: levels.sort((a, b) => a - b).join(","),
          ddWatchPct: args.ddWatchPct,
        })
        .where(eq(schema.rules.id, 1));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addEarnings: defineAction({
    description: "手动添加一条财报日历记录。",
    request: z.object({
      symbol: z.string().trim().min(1).max(10),
      reportDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      timing: z.string().max(10).default(""),
      epsEst: z.string().max(30).default(""),
      note: z.string().max(200).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const inserted = await db
        .insert(schema.earnings)
        .values({
          symbol: args.symbol.toUpperCase(),
          reportDate: args.reportDate,
          timing: args.timing || null,
          epsEst: args.epsEst || null,
          source: "手动录入",
          note: args.note,
        })
        .returning({ id: schema.earnings.id });
      ctx.invalidateQueries();
      const row = inserted[0];
      if (!row) throw new Error("添加失败");
      return { id: row.id };
    },
  }),

  deleteEarnings: defineAction({
    description: "删除一条财报日历记录。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.earnings).where(eq(schema.earnings.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteAlert: defineAction({
    description: "删除一条历史预警记录。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.alerts).where(eq(schema.alerts.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
} satisfies ActionsModule;
