# 导出清单 — 美股投资监控中心 Space 源码（v10 快照）

导出日期：2026-11-30（北京时间）。来源：本机 Space
`mei-gu-tou-zi-jian-kong-zhong-xin`（美股投资监控中心，**v10**，正式库当前版本）。
导出方式：Muse 代理从 `~/workspace/ts-spaces/<slug>/` 复制源码文件，
未修改原 Space 的任何文件，未读取 `app.db`。

## 版本沿革（相对 GitHub 的差异）

GitHub 仓库 `skywalker0507/muse-stock-monitor` 的 main 分支目前停在
Codex PR #1 的合并提交 644f1d9（即 v8 合并前的 Codex 代码）。本次推送
把正式库 v10 的全部内容带上 GitHub，包括：

- v4：P0 确定性交易日历与会话日期、52 周窗口按日历 364 天截取、指数
  涨跌幅写入前验算、MU 52 周低 221.69、纳指100 -0.64%。
- v5：全站闪屏静态渲染修复。
- v6：QQQM/VOO 分组修正、GOOG 预警校正、PE/财报确定性校验、资讯四步
  隔离、「系统演进」页与 evolution_items 表。
- v7：refreshNews 取消调用内 60 秒重试（单次 120 秒内返回分步汇总）。
- v8：合入 Codex 首版（投资计划、风险信号、邮件队列、行情证据校验、
  监测心跳、投资信号页），迁移重编号为 0006/0007。
- v9：「投资信号」页入口修复（用户反馈找不到该页）。
- v10：IMP-014 判断跟踪 1/5/20 日表现回填修复（按交易日历重算，
  2026-11-25 的 5 条判断 ret1d：MU +7.60%、NVDA +0.80%、AMD +4.56%、
  AVGO +3.82%、GOOG +0.54%）。

## 包含（35 个文件）

| 文件 | 说明 |
|---|---|
| `AGENTS.md` | 构建与数据规则（构建须走平台工具、勿直读 app.db） |
| `DATA-PLAN.md` | 数据来源、口径修正、预警状态机、被拒方案记录 |
| `INVESTMENT_MONITORING.md` | 投资计划、风险监测与 QQ 邮件的运维说明 |
| `MUSE_INTEGRATION.md` | 外部开发总规范（运行环境、部署、限制） |
| `space.json` | `runtime: typescript`，`platformVersion: 31`，`managedCronJobs` 每日 05:30 Asia/Shanghai 调 `scheduledRefresh` |
| `package.json` | 依赖基线；`@hatch/space-sdk` 为 `file:/opt/hatch/skills/spaces/ts-runtime/dist/space-sdk.tgz`（仅 Muse 内有效，外部装不上） |
| `bunfig.toml` | Bun 安装配置（独立缓存） |
| `bun.lock` | 锁定版本 |
| `tsconfig.base.json` | 严格模式基线 |
| `icon.webp` | Space 图标（**二进制文件，GitHub 快照推送不支持二进制内容，传仓库时排除；需要时可另行上传**） |
| `client/build.mjs` | `buildClient()` 打包入口 |
| `client/index.html` | 入口 HTML（`lang="zh-CN"`） |
| `client/tsconfig.json` | 前端类型检查配置 |
| `client/src/App.tsx` | 界面 |
| `client/src/api.ts` | 类型化 RPC 客户端 |
| `client/src/globals.d.ts` | `*.css` 模块声明 |
| `client/src/investment.tsx` | 投资信号页（投资计划/风险信号/邮件队列） |
| `client/src/main.tsx` | 根节点 + `spaceQueryClient` |
| `client/src/theme.css` | Tailwind + 明暗主题 |
| `server/tsconfig.json` | 服务端类型检查配置 |
| `server/src/actions.ts` | 全部 Server Actions（31 个，含 10 个投资 Action） |
| `server/src/investment.ts` | 投资计划/信号/邮件队列逻辑 |
| `server/src/investment-health.ts` | 监测心跳（价格/停牌/SEC/邮件） |
| `server/src/market-evidence.ts` | 行情证据校验（代码精确匹配/仅美元/时效/日线冲突剔除） |
| `server/src/schema.ts` | Drizzle 表定义 |
| `drizzle/0001_initial.sql` | 模板遗留 `entries` 表 |
| `drizzle/0002_create_monitoring_tables.sql` | 监控表 |
| `drizzle/0003_alert_state_machine_and_data_quality.sql` | 预警状态机与数据质量修正 |
| `drizzle/0004_p0_calendar_window_index_verify_fundamentals_judgments_alert_lifecycle.sql` | P0 交易日历/窗口/指数验算/基本面/判断/预警生命周期 |
| `drizzle/0005_fix_groups_fundamentals_validation_evolution_items.sql` | 分组修正、基本面校验、evolution_items 表 |
| `drizzle/0006_investment_plans_signals_and_mail_queue.sql` | 投资计划/信号/邮件队列表（Codex 0004 重编号） |
| `drizzle/0007_market_evidence_columns_and_legacy_backfill.sql` | 行情证据列与存量回填（Codex 0005 重编号） |
| `drizzle/meta/_journal.json` | 迁移清单（0001–0007） |

## 已排除

- `node_modules/`（含真实 SDK 运行时——**不导出**）
- `app.db` / `app.db-wal` / `app.db-shm`（运行时数据库，含用户监控数据）
- `client/dist/`、`client/dist-cvm/`、`server/dist/`、`.space-build/`、
  `.space-build-cvm/`（构建产物）
- `audits/`（构建审计截图与报告）
- `.harness/`、`.tsbuildinfo.*`、`.xmds-icon`（构建中间态与平台元数据）
- 凭据与密钥：导出前对全部源码文件做密钥扫描
  （`api_key|secret|password|token|bearer|@qq.com` 等），**零命中**。
  源码中不含任何邮箱、Token 或用户个人数据；持仓为空（用户未录入）。

## 注意：GitHub 上两份已作废的迁移文件

仓库里 Codex 的 `drizzle/0004_investment_signals_and_mail.sql` 与
`drizzle/0005_market_evidence_and_risk_health.sql` 已被正式库的
0006/0007（同内容、重编号）取代，且与正式库的 0004/0005（P0 与分组
修正）重名冲突。快照推送不删文件，这两份须另行删除，以
`drizzle/meta/_journal.json`（0001–0007）为准。

## 回导方式

外部改完后交给 Muse，由 Muse 合入 `~/workspace/ts-spaces/<slug>/`，
经平台构建工具 build → audit → 发布为新版本。不要直接覆盖目录
文件、不要手跑 `bun run build` 发布（AGENTS.md 原文要求）。
数据库随版本保留；外部代码合入正式库前须经 Muse 审阅，且用户须
针对“运行外部代码”的风险明确确认（2026-11-27 两次构建曾因此被
执行风险检查阻断）。
