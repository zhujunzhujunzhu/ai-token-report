/**
 * 本地统计门面 —— CLI 与本地服务共用的**唯一取数入口**。
 *
 * ## 两条路径，一个口径
 *
 * ```
 *              ┌─ SQL 路径（默认）: 增量 ingest → SQL 查询 → TokenCounts
 * 统计请求 ────┤
 *              └─ 直扫路径（降级）: scanAll → 内存聚合 → TokenCounts
 * ```
 *
 * 两条路径**产出的都是同一套 `TokenCounts`**，派生指标一律交给调用方
 * 用 `derive()` / `shared/metrics.ts` 计算。因此无论走哪条，
 * 页面与命令行的数字都逐位相同。
 *
 * ## 🚨 为什么必须有降级路径
 *
 * 本地库是**日志的派生物**，不是真值。以下情况都可能发生：
 *
 * | 情况 | 现象 |
 * |---|---|
 * | 磁盘满 / 权限变更 | 建库失败 |
 * | 库文件被其他工具写坏 | `SQLITE_CORRUPT` |
 * | 多进程并发写 | `SQLITE_BUSY` 超时 |
 *
 * 抛错会让本地页白屏、CLI 直接失败 —— 而用户只是想看个数字。
 * 降级为直扫日志虽然慢（实测 15.7 秒），但**结果是正确的**，
 * 这远好过「打不开」。这与仓库既定的「解析失败要降级不要抛错」一致。
 *
 * ★ 但「直扫」只留给**库真的打不开、或库里一条事件都没有**：
 *   锁冲突、写失败、以及「重建时日志读取不完整」都只意味着**本次没刷成**，
 *   库里的旧数据仍然可读 —— 那时继续读库并如实提示，比全量直扫好得多
 *   （本机实测：重建失败 73 秒 + 随后直扫 831 MB，面板卡两分钟，而数还是旧数）。
 *
 * ## 新鲜度：ingest 前置
 *
 * 每次取数前先跑一次增量 `ingest()`。热态下 L1 让所有文件零解压跳过，
 * 实测只需 ~9 ms（196 次 stat），因此可以把「库比日志旧」的窗口
 * 压到一次请求之内 —— 直扫路径最被称道的「天然最新」得以保留。
 *
 * ## 用法
 *
 * ```ts
 * const s = await openStats({ sessionsRoot, dbPath, period: 'today' })
 * try {
 *   const total = s.totals()              // TokenCounts（四项独立）
 *   const rows  = s.groups('provider')    // 分组
 *   const pts   = s.series('day')         // 时间序列（含补零）
 * } finally {
 *   s.close()
 * }
 * ```
 */

import type { Database } from './driver.js'
import { readLocalRollup, readLocalRollupSummary, rollupSupportsDimension, type LocalRollupSnapshot } from './local-rollup.js'
import { existsSync, rmSync } from 'node:fs'

import {
  aggregate,
  projectName,
  timeSeries,
  totalOf,
  type GroupDimension,
  type GroupRow,
  type ProjectNameResolver,
} from '../aggregate.js'
import { resolveRange } from '../range.js'
import { scanAll, scanAllSources, sessionsRootList, type ScanOptions, type SessionsRootInput } from '../scanner.js'
import { registeredSources } from '../sources/registry.js'
import type { SourceRoot } from '../sources/types.js'
import { ingestPlainSources } from './ingest-plain.js'
import type { ScanDiagnostics, TokenCounts, UsageRecord } from '../types.js'
import { ingest, isRebuildIncompleteError, openDatabaseForIngest, readWatermarks } from './ingest.js'
import { projectResolverFromRules } from './project-alias.js'
import type { LocalProjectAliasRule } from './local-project-alias.js'
import {
  queryGroups,
  queryRecords,
  queryDbStats,
  queryScanDiagnostics,
  querySessionCount,
  querySeries,
  queryTotals,
} from './query.js'

/** 数据源模式。 */
export type StatsSource = 'sql' | 'scan'

/** 打开统计会话的选项。 */
export interface OpenStatsOptions {
  /**
   * 会话日志根。**一组**（同一台机器上并存多套 DSH）或单个（兼容老调用点）。
   *
   * ★ 库路径与直扫路径吃的是**同一个**入参：多根合并的口径只有一份实现，
   *   否则「库给出并集、直扫只给单根」会变成同一台机器上两个数字。
   */
  sessionsRoot: SessionsRootInput
  /** 本地库路径。 */
  dbPath: string
  /**
   * **带来源**的会话日志根（多客户端）。
   *
   * 给了它就按来源分派（DSH 走 zstd 分帧、Codex 走纯文本），
   * 且**库路径只接 DSH**：本地库的 `source` 列与按来源水位线落地之前，
   * 「混着来源去 ingest」会让非 DSH 的记录一条也进不了库而**不报错**。
   * 所以只要这里面出现非 DSH 来源，本次一律改走直扫并给出 `degradedReason`。
   */
  sourceRoots?: readonly SourceRoot[]
  /**
   * 只统计这些来源（缺省 = 库里的全部来源）。
   *
   * ⚠️ 收窄到**部分**来源时会绕过汇总表（`usage_rollup_*` 的键里没有来源），
   *   见 `openStats` 里的 `scoped`。全选与不传等价。
   */
  sources?: readonly string[]
  /**
   * 额外要报出来的**缺失**根（`sourceRoots` 只含存在的根，缺失的那部分在
   * `resolveSourceRoots()` 的 `missing` 里）。不传就只按 `sessionsRoot` 判定。
   */
  missingRoots?: readonly string[]
  /** 具名周期（与 CLI `--period` 同义）。缺省 = 全部时间。 */
  period?: string
  /** 显式起始 / 结束（epoch ms），优先于 `period`。 */
  sinceMs?: number
  untilMs?: number
  /** provider 子串匹配（大小写不敏感）。 */
  providers?: string[]
  /** model 子串匹配。 */
  models?: string[]
  /** 强制走直扫日志（`--no-db`，用于对照验证）。 */
  forceScan?: boolean
  /** 进度回调（长扫描时给终端反馈）。 */
  onProgress?: (done: number, total: number, file: string) => void
  /** 跳过日志 ingest；显式启用 rollup 时仍可能补齐可重建的派生索引。 */
  readOnly?: boolean
  /** 本机面板使用持久化小时/会话派生索引，旧调用方行为保持不变。 */
  rollup?: boolean | 'summary'
  /** 文件观察器提供的变化日志；缺省仍做完整对账。 */
  changedFiles?: string[]
  /**
   * ★ **本机项目名称别名**（`project` 维度的折叠规则）。
   *
   * 规则来自数据目录下的 `project-aliases.txt`（`loadLocalProjectAliases()`），
   * 这里收的是**已经解析好的纯数据**而不是一个函数：`StatsContext` 会经
   * `postMessage` 过线到统计线程（见 `dsh-plugin/src/stats-worker-client.ts`），
   * 函数过不去 —— 传函数会让「面板走线程」这条路上的别名静默不生效。
   *
   * ⚠️ 它只影响**分组键**（`project` 维度），不影响 `totals` / `series` /
   *   `records`：别名是显示口径，不是过滤条件。
   */
  projectAliases?: readonly LocalProjectAliasRule[]
}

/**
 * 一个已就绪的统计会话。
 *
 * 持有库连接（sql 路径）或全量记录（scan 路径），提供统一的查询方法。
 * **用完必须 `close()`** —— 否则 WAL 文件不会回收。
 */
export class StatsSession {
  readonly source: StatsSource
  readonly scannedAt: number
  /** 降级原因。仅在确实发生过失败时存在。 */
  readonly degradedReason?: string
  /** 解析后的时间窗标签（供页面/终端显示口径）。 */
  readonly rangeLabel: string
  readonly sinceMs?: number
  readonly untilMs?: number
  /** 库路径（sql 路径才有）。 */
  readonly dbPath?: string
  /** ★ 本次统计**实际读取**的会话日志根（多套 DSH 时会有多个）。 */
  readonly sessionsRoots: string[]
  /**
   * 配置里给了、但目录不存在因而被跳过的根。
   *
   * 与 `sessionsRoots` 分开是刻意的：「加了 home 数字没变」既可能是正确的
   * 镜像去重，也可能是那个根根本不存在 —— 两者必须能分辨。
   */
  readonly missingRoots: string[]
  /**
   * ★ 本次统计读的根，**带来源**（多客户端）。
   *
   * 与上面的 `sessionsRoots`（扁平路径）并存而不是替换它：老调用方只认路径数组，
   * 而「这些根分别属于哪个来源」是新信息，多客户端下页面必须能回答
   * 「这个数字是谁的」。
   */
  readonly sourceRoots: readonly SourceRoot[]

  readonly #providers: string[]
  readonly #models: string[]
  /** 来源筛选（空 = 不过滤，即库里全部来源）。 */
  readonly #sources: string[]
  /**
   * ★ 项目名解析器 —— `project` 维度的**唯一**入口。
   *
   * 由 `openStats` 从 `projectAliases` 装配一次（`projectResolverFromRules`），
   * 三条分组路径（SQL / 直扫 / 汇总表）共用它，并经 `projectNameOf` 暴露给
   * 金额分桶的调用方 —— 同一个会话里 token 行与金额行必须用同一个解析器
   * （见 `db/cost.ts` 的 `costByGroupOf`）。
   */
  readonly #projectOf: ProjectNameResolver
  /** sql 路径下的库连接。 */
  #db: Database | null = null
  /** scan 路径下的全量记录。 */
  #records: UsageRecord[] | null = null
  #rollup?: LocalRollupSnapshot
  #summaryCounts?: TokenCounts
  #sessions: number
  #diagnostics: ScanDiagnostics | null
  #closed = false

  // ★ 构造函数刻意公开：`StatsSession` 的两个工厂（`openStats` 的
  //   SQL 分支与 `scanPath` 降级分支）都需要构造它，而它们不是静态方法。
  //   把构造逻辑收敛在 `openStats` 里、用文档说明「不要直接 new」，
  //   比为了封住构造函数把两条分支塞进同一个巨型函数要好维护。
  constructor(init: {
    source: StatsSource
    scannedAt: number
    degradedReason?: string
    rangeLabel: string
    sinceMs?: number
    untilMs?: number
    dbPath?: string
    providers: string[]
    models: string[]
    /** 来源筛选（可选；缺省 = 不过滤）。 */
    sources?: readonly string[]
    db: Database | null
    records: UsageRecord[] | null
    sessions: number
    diagnostics: ScanDiagnostics | null
    rollup?: LocalRollupSnapshot
    summaryCounts?: TokenCounts
    sessionsRoots?: string[]
    missingRoots?: string[]
    sourceRoots?: readonly SourceRoot[]
    /** 项目名解析器（缺省 = `projectName()` 的旧口径）。 */
    projectOf?: ProjectNameResolver
  }) {
    this.source = init.source
    this.scannedAt = init.scannedAt
    if (init.degradedReason) this.degradedReason = init.degradedReason
    this.rangeLabel = init.rangeLabel
    if (init.sinceMs !== undefined) this.sinceMs = init.sinceMs
    if (init.untilMs !== undefined) this.untilMs = init.untilMs
    if (init.dbPath) this.dbPath = init.dbPath
    this.sessionsRoots = init.sessionsRoots ?? []
    this.missingRoots = init.missingRoots ?? []
    this.sourceRoots = init.sourceRoots ?? []
    this.#providers = init.providers
    this.#models = init.models
    this.#sources = init.sources === undefined ? [] : [...init.sources]
    this.#projectOf = init.projectOf ?? projectName
    this.#db = init.db
    this.#records = init.records
    this.#sessions = init.sessions
    this.#diagnostics = init.diagnostics
    this.#rollup = init.rollup
    this.#summaryCounts = init.summaryCounts
  }

  /** 查询过滤条件（子串匹配数组只在非空时带上）。 */
  #filter(): {
    sinceMs?: number
    untilMs?: number
    providers?: string[]
    models?: string[]
    sources?: string[]
  } {
    return {
      ...(this.sinceMs !== undefined ? { sinceMs: this.sinceMs } : {}),
      ...(this.untilMs !== undefined ? { untilMs: this.untilMs } : {}),
      ...(this.#providers.length > 0 ? { providers: this.#providers } : {}),
      ...(this.#models.length > 0 ? { models: this.#models } : {}),
      // 🚨 **来源筛选必须在这里也带上**：查询（totals / groups / series / records）
      //   走的是这个方法，而不是 `openStats` 里那份 filter ——
      //   只在 openStats 里加 `sources` 的话，会话数那张卡片筛了、其余全不筛，
      //   表现是「按来源筛选似乎生效了一部分」，比完全无效更难发现。
      ...(this.#sources.length > 0 ? { sources: this.#sources } : {}),
    }
  }

  /** 涉及的会话数（按当前过滤条件去重）。 */
  get sessions(): number {
    return this.#sessions
  }

  /** 诊断信息。scan 路径总有；sql 路径为 null（诊断见 `dbDiagnostics()`）。 */
  get diagnostics(): ScanDiagnostics | null {
    return this.#diagnostics
  }

  /**
   * 项目名解析器（**与 `groups('project')` 用的是同一个**）。
   *
   * ★ 存在的理由是金额：`costByGroupOf()` 必须拿到同一个解析器，否则
   *   `project` 维度的 token 行与金额行会对不上（页面上只表现为「费用列缺几行」）。
   *   调用方**不要**自己按规则再装一个 —— 那就是第二个解析器。
   */
  get projectNameOf(): ProjectNameResolver {
    return this.#projectOf
  }

  /** 总计（四项独立 + calls）。派生指标请用 `derive()`。 */
  totals(): TokenCounts {
    if (this.#summaryCounts) return this.#summaryCounts
    if (this.#rollup) return this.#rollup.counts
    if (this.#db) return queryTotals(this.#db, this.#filter())
    return totalOf(this.#records ?? [])
  }

  /**
   * 分组聚合。
   *
   * 两条路径都返回 `GroupRow[]` 同构结果，且排序规则一致
   * （时间维度升序、其余按用量降序）。
   */
  groups(dim: GroupDimension): GroupRow[] {
    // ⚠️ 来源维度刻意**不**走汇总表：汇总 cell 的键里没有来源，读它只会得到
    //   一段 undefined 的键（见 `rollupSupportsDimension` 的注释）。
    //   ★ 项目维度**照常**走汇总表：解析器在 `readLocalRollup()` 时已经装进快照，
    //     三条路径的项目名因此同源（见 `LocalRollupSnapshot.projectOf`）。
    if (this.#rollup && rollupSupportsDimension(dim)) return this.#rollup.groups(dim)
    if (this.#db) {
      return queryGroups(this.#db, dim, this.#filter(), undefined, undefined, this.#projectOf).map((r) => ({
        key: r.key,
        counts: r.counts,
        // metrics 由调用方用 derive() 计算；这里先给零值占位，
        // 避免 core/db 自己实现一遍公式（铁律 1）。
        metrics: derivePlaceholder(),
        firstTime: r.firstTime,
        lastTime: r.lastTime,
        sessions: r.sessions,
      }))
    }
    return aggregate(this.#records ?? [], dim, this.#projectOf)
  }

  /**
   * 时间序列。
   *
   * ⚠️ SQL 路径**也要补零**，且规则必须与 `timeSeries()` 完全一致。
   *   这里直接复用 `timeSeries()` 的补零逻辑（把 SQL 的桶喂进去），
   *   而不是重写一遍 —— 否则会出现「命令行 30 个点、页面 4 个点」。
   */
  series(granularity: 'day' | 'hour', fillGaps = true): SeriesPointCounts[] {
    if (this.#rollup) {
      const points = this.#rollup.series(granularity)
      return fillGaps ? renderSeriesGaps(points, granularity) : points
    }
    if (this.#db) {
      const points = querySeries(this.#db, granularity, this.#filter())
      if (!fillGaps) return points
      return renderSeriesGaps(points, granularity)
    }
    return timeSeries(this.#records ?? [], granularity, fillGaps).map((p) => ({
      bucket: p.bucket,
      counts: p.counts,
    }))
  }

  /**
   * 物化全部记录。
   *
   * `crossTabRanked()` 等能力目前只接受 `UsageRecord[]`（CLI 的 `--cross` 走这条）。
   * 实测 16,021 条约 20 ms，可接受。
   */
  records(): UsageRecord[] {
    if (this.#db) return queryRecords(this.#db, this.#filter()) as UsageRecord[]
    return this.#records ?? []
  }

  /** 库侧诊断（sql 路径）。scan 路径返回 null。 */
  dbDiagnostics(): ReturnType<typeof queryDbStats> | null {
    return this.#db ? queryDbStats(this.#db) : null
  }

  /**
   * 上次 ingest 期间观察到的解析诊断（sql 路径）。
   *
   * 与 `diagnostics` 的区别：`diagnostics` 只在**本进程本轮扫描过**时才有值，
   * 而这个是**从库里读回上一轮 ingest 记录下来的**，因此热态请求
   * （全部文件被 L1 跳过、本轮无扫描）也能拿到有意义的数字。
   *
   * scan 路径返回 null —— 那条路径直接用 `diagnostics` 即可。
   */
  scanDiagnostics(): ReturnType<typeof queryScanDiagnostics> | null {
    return this.#db ? queryScanDiagnostics(this.#db) : null
  }

  /** 关闭底层连接。可重复调用。 */
  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#db?.close()
    this.#db = null
    this.#records = null
  }
}

/**
 * 打开统计会话。
 *
 * 默认走 SQL：先增量 ingest（保证新鲜），再查库。
 * 库**真的不可用**（打不开 / 文件损坏到读不出表）时降级为直扫日志，
 * 并把原因带在 `degradedReason` 上 —— 静默降级会让人以为「库没生效」，带上原因才能排查。
 *
 * ★ 「本次没刷成」**不算**库不可用：库被占用、写失败、重建时日志读取不完整，
 *   一律继续读库里的旧数据 + 如实说明原因（见下方 `refresh.failure` 分支）。
 *
 * ## 🚨 两条「不要把慢路径放大」的护栏（本地页切时间窗卡死的根因）
 *
 * 1. **单飞**：同一份工作（同一组根 + 同一个库）在同一进程里只跑一次，
 *    后来的并发请求共享它的结果。本地页一次取数就发 3 个并发请求
 *    （overview / series / breakdown），而每个请求都会先跑一轮 ingest ——
 *    没有单飞时，冷启动那一轮是**三份全量建库**（本机实测第一轮 40 秒，
 *    单飞之后只剩一份 20 秒）。降级直扫同理：三份 20~30 秒的扫描会把整个事件循环占满。
 *
 * 2. **库被占用**（`database is locked`）**不降级**：那只是「别人正在写」，
 *    库里的数据仍然可读。原来的实现把它当成「库不可用」，于是**一次瞬时的锁冲突
 *    变成 20~30 秒的全量直扫**（本机实测：另一个连接持锁 8 秒 ⇒ 3 个并发请求
 *    各 51 秒；改完是 5.7 秒且不烧 CPU）。现在这种情况下本次直接读库
 *    （可能比日志旧一个轮回），并把原因带进 `degradedReason`；
 *    只有「库真的打不开 / 真的坏了」才直扫。
 *
 * ⚠️ 单飞的键必须**覆盖全部输入**（根、时间窗、筛选、变更文件），
 *   否则两次不同的取数会共享同一份结果 —— 那是静默错数，比慢严重得多。
 */
export async function openStats(opts: OpenStatsOptions): Promise<StatsSession> {
  // ★ 存在性只在这里判一次，库路径与直扫路径共用同一份结果：
  //   两条路径必须对「读了哪几个根」给出完全一致的答案。
  const presentRoots: string[] = []
  const missingRoots: string[] = []
  for (const root of sessionsRootList(opts.sessionsRoot)) {
    if (existsSync(root)) presentRoots.push(root)
    else missingRoots.push(root)
  }
  // 非 DSH 来源的缺失根由调用方带进来（它们不在 `sessionsRoot` 里）——
  // 「配了但读不到」必须逐项报出，与「本来就没有」是两件事。
  for (const path of opts.missingRoots ?? []) {
    if (!missingRoots.includes(path)) missingRoots.push(path)
  }

  const range = resolveRange({
    ...(opts.period ? { period: opts.period } : {}),
  })
  // 显式 since/until 覆盖 period（与 CLI 的 --since/--until 语义一致）
  const sinceMs = opts.sinceMs ?? range.sinceMs
  const untilMs = opts.untilMs ?? range.untilMs
  const rangeLabel = range.label

  const providers = opts.providers ?? []
  const models = opts.models ?? []

  // ★ 项目名称别名（本机口径）只在这里装配一次：规则 → 解析器的实现只有一份
  //   （`project-alias.ts` 的 `projectResolverFromRules`），SQL / 直扫 / 汇总表
  //   三条分组路径共用它。零条规则时它就是 `projectName` 本身 ⇒ 没配别名的行为
  //   与迁移前逐字节相同。
  const projectOf = projectResolverFromRules(opts.projectAliases ?? [])

  // 时间窗参数（两种路径共用同一份形状，避免某一支漏掉一边而另一支带上）
  const window = {
    ...(sinceMs !== undefined ? { sinceMs } : {}),
    ...(untilMs !== undefined ? { untilMs } : {}),
  }

  // 来源筛选只在调用方**显式收窄**时加：全选与不加完全等价，
  // 而生成一个 N 项的 `IN (...)` 只是白费。
  //
  // ⚠️ 必须在 `scanPath` **之前**算出来：直扫路径（显式 `forceScan`，或库不可用时的
  //    降级目标）也要吃它 —— 见下方 `sourceAllowed`。
  const allSources = registeredSources().length
  const narrowSources: string[] | undefined = opts.sources !== undefined && opts.sources.length > 0 && opts.sources.length < allSources
    ? [...opts.sources]
    : undefined

  // ── 直扫路径（显式强制，或作为降级目标）──────────────────────────
  const scanPath = async (degradedReason?: string): Promise<StatsSession> => {
    const typedRoots = opts.sourceRoots
    // 🚨 来源筛选在直扫路径上**同样必须生效**：收窄来源时只扫这些来源的根，
    //   并且在候选记录上**再筛一次**。
    //   漏掉这里的后果是「库不可用 → 自动降级为直扫」时筛选**静默失效**：
    //   面板 / 工具筛了一个来源却拿到**全部来源**的数字，而它与「筛了但本来
    //   就只有这些」在输出上完全一样（实测：`?source=codex` 回落成 DSH 的 1,110）。
    //   记录级那一遍不是冗余：根与来源的对应关系来自**配置**，记录上的 `source`
    //   才是**事实**，两者不一致时以事实为准（与 SQL 路径按 `source` 列筛同一口径）。
    const allowedSources = narrowSources
    const sourceAllowed = (source: string): boolean =>
      allowedSources === undefined || allowedSources.includes(source)
    const scannableRoots = typedRoots?.filter((root) => sourceAllowed(root.source))
    const scanKey = [
      'scan',
      typedRoots !== undefined
        ? typedRoots.map((root) => `${root.source}:${root.path}`).join('|')
        : presentRoots.join('|'),
      // ★ 单飞的键必须覆盖「算哪些来源」，否则先来的全量直扫会被后来的筛选请求复用
      allowedSources === undefined ? '*' : [...allowedSources].sort().join('|'),
      sinceMs ?? '*',
      untilMs ?? '*',
      providers.join('|'),
      models.join('|'),
    ].join('\u0000')

    const outcome = await singleFlight(scanFlights, scanKey, async (): Promise<ScanOutcome> => {
      const scanned = scannableRoots !== undefined
        ? await scanAllSources(scannableRoots, {
          providers,
          models,
          ...window,
          ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
        })
        : await scanAll(sourceAllowed('dsh') ? presentRoots : [], {
          providers,
          models,
          ...window,
          ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
        })
      const records = allowedSources === undefined
        ? scanned.records
        : scanned.records.filter((record) => allowedSources.includes(record.source))
      return {
        records,
        // ★ 与 SQL 路径一致：按过滤后的记录去重，而不是用文件数。
        //   文件数会包含「有文件但这段时间没调用」的会话，让卡片虚高。
        sessions: new Set(records.map((r) => r.sessionId)).size,
        diagnostics: scanned.diagnostics,
      }
    })

    return new StatsSession({
      source: 'scan',
      ...(degradedReason ? { degradedReason } : {}),
      scannedAt: Date.now(),
      rangeLabel,
      ...window,
      providers,
      models,
      ...(allowedSources !== undefined ? { sources: allowedSources } : {}),
      db: null,
      records: outcome.records,
      sessions: outcome.sessions,
      diagnostics: outcome.diagnostics,
      sessionsRoots: opts.sourceRoots?.map((root) => root.path) ?? presentRoots,
      ...(opts.sourceRoots !== undefined ? { sourceRoots: opts.sourceRoots } : {}),
      missingRoots,
      projectOf,
    })
  }

  // ★ 来源分流：DSH 走 `ingest()`（zstd 分帧那条成熟路径），其余纯文本来源走
  //   `ingestPlainSources()`（文件级 L1 + `event_id` 去重）。两条路写进**同一张表**，
  //   靠 `source` 列区分；库查询因此天然是「全部已选来源的并集」。
  const dshRoots = opts.sourceRoots === undefined
    ? presentRoots
    : opts.sourceRoots.filter((root) => root.source === 'dsh').map((root) => root.path)
  const plainRoots = opts.sourceRoots?.filter((root) => root.source !== 'dsh') ?? []

  if (opts.forceScan) return scanPath()

  let db: Database
  try {
    db = openDatabaseForIngest(opts.dbPath)
  } catch (err) {
    return scanPath(`本地库不可用，已降级为直扫日志：${msg(err)}`)
  }

  try {
    // ── ingest 前置：热态约 9 ms，把「库旧于日志」的窗口压到最小 ────────
    //    ★ 单飞 + 「被占用不降级」，见 `openStats` 的 🚨 注释。
    let refresh: RefreshOutcome = {}
    if (!opts.readOnly && (dshRoots.length > 0 || plainRoots.length > 0)) {
      refresh = await refreshLocalDb({
        dbPath: opts.dbPath,
        dshRoots,
        plainRoots,
        ...(opts.changedFiles ? { changedFiles: opts.changedFiles } : {}),
        ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
      })
      if (refresh.failure !== undefined) {
        // ★ 只要库里已经有事件，本次刷新失败就**继续读库**（数据是上一次入库的结果）。
        //   重建失败（日志损坏）、库被占用、写失败都属于「本次没刷成」——
        //   库本身仍然可读。原来只给「库被占用」开了这条路，重建失败会降级直扫：
        //   本机实测一次 73 秒的重建失败 + 一次 831 MB 全量直扫，面板卡两分钟，
        //   而数还只是旧数。只有「库里一条事件都没有」才直扫（另一个进程正在
        //   冷建库时，只有直扫才拿得到数）。
        if (!hasAnyEvent(db)) {
          db.close()
          return scanPath(`本地库不可用，已降级为直扫日志：${refresh.failure}`)
        }
      }
    }

    // 来源筛选只在调用方**显式收窄**时加（`narrowSources` 已在 `scanPath` 之前算好，
    // 直扫路径与库路径共用同一个判定）：全选与不加完全等价，
    // 而生成一个 N 项的 `IN (...)` 只是白费。
    const filter = {
      ...window,
      ...(providers.length > 0 ? { providers } : {}),
      ...(models.length > 0 ? { models } : {}),
      ...(narrowSources !== undefined ? { sources: narrowSources } : {}),
    }

    // 🚨 汇总表（`usage_rollup_*`）的键里**没有来源**：带着来源筛选去读汇总，
    //   会静默按「全部来源」出数（筛了 Codex 却拿到 DSH+Codex）。
    //   所以收窄来源时一律绕过汇总表，走 `usage_event` 上的 SQL 聚合。
    const scoped = narrowSources !== undefined
    const summary = !scoped && opts.rollup === 'summary' ? readLocalRollupSummary(db, filter) : undefined
    // ★ 汇总表路径也要吃解析器：本机面板走的正是它（`rollup: true`），
    //   漏传会变成「SQL 路径折叠了、面板没折叠」—— 两条路径的数字都「看起来正常」。
    const rollup = !scoped && opts.rollup === true ? readLocalRollup(db, filter, projectOf) : undefined
    return new StatsSession({
      source: 'sql',
      scannedAt: Date.now(),
      rangeLabel,
      ...(refresh.failure !== undefined
        ? {
          // ★ 这是一条**诚实性**要求：数还是库里的旧数，但必须说清「本次没刷成」。
          //   静默给出旧数据会让人以为「日志里就是这些」，而差的是最近这一小段。
          //   「重建失败」与「库被占用/写失败」分开措辞：前者是日志侧问题，
          //   后者的原因通常是另一个写入者 —— 两种都不是「库坏了」。
          degradedReason: refresh.rebuild === true
            ? `本地库本次未能重建（${refresh.failure}），本次显示的是上一次入库的结果`
            : `本地库暂时不可写（${refresh.failure}），本次显示的是上一次入库的结果`,
        }
        : {}),
      ...window,
      dbPath: opts.dbPath,
      providers,
      models,
      ...(narrowSources !== undefined ? { sources: narrowSources } : {}),
      db,
      records: null,
      sessions: summary?.sessions ?? rollup?.sessions ?? querySessionCount(db, filter),
      ...(summary ? { summaryCounts: summary.counts } : {}),
      ...(rollup ? { rollup } : {}),
      diagnostics: null,
      sessionsRoots: opts.sourceRoots?.map((root) => root.path) ?? presentRoots,
      ...(opts.sourceRoots !== undefined ? { sourceRoots: opts.sourceRoots } : {}),
      missingRoots,
      projectOf,
    })
  } catch (err) {
    // 库不可用 ⇒ 降级直扫。原因必须带出去，否则用户无法判断
    // 「这次慢」是因为库坏了还是因为日志真的变大了。
    try {
      db.close()
    } catch {
      /* 关闭失败不影响降级 */
    }
    return scanPath(`本地库不可用，已降级为直扫日志：${msg(err)}`)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 进程内单飞 —— 「同一份工作只做一次」
// ─────────────────────────────────────────────────────────────────────────────

/** 一次「刷新本地库」（两路 ingest）的结果。刻意**不抛错**，好让调用方区分占用与损坏。 */
interface RefreshOutcome {
  /** 刷新失败的原因（成功时缺席）。 */
  failure?: string
  /** true = 库正被别的写入者占用（数据仍可读，只是可能比日志旧一点）。 */
  locked?: boolean
  /**
   * true = 失败来自「重建时日志读取不完整」（日志侧问题，库本身可读）。
   *
   * 与 `locked` 一样**不是**「库不可用」：数还是库里的旧数，必须如实说明
   * 「本次没刷新」，但绝不能因此改走全量直扫。
   */
  rebuild?: boolean
}

/** 一次「直扫日志」的结果（并发请求共享，避免多份 20~30 秒的扫描同时跑）。 */
interface ScanOutcome {
  records: UsageRecord[]
  sessions: number
  diagnostics: ScanDiagnostics
}

/** 刷新（ingest）的单飞表：键 = 库 + 这轮要读的根 + 变更文件。 */
const refreshFlights = new Map<string, Promise<RefreshOutcome>>()
/** 直扫的单飞表：键 = 根 + 时间窗 + 筛选。 */
const scanFlights = new Map<string, Promise<ScanOutcome>>()

/**
 * 重建失败后的重试冷却。
 *
 * 重建是**全量重扫**：本机实测 1352 个日志文件 / 831 MB 约 73 秒。失败原因通常是
 * 某个日志文件永久损坏（中间/尾部坏帧），它不会在一次轮询间隔内自己变好。
 * 没有冷却时，面板每次轮询（一次取数还会发 3 个并发请求）都要先白等一轮全量扫描，
 * 表现就是「页面一直转圈、永远读不出来」—— 而库本身一直可读。
 *
 * 冷却期后自动重试：使用者修好日志、或新会话文件补齐后无需重启即可恢复，
 * 所以刻意不做成「永久禁用重建」。
 */
const REBUILD_RETRY_COOLDOWN_MS = 5 * 60_000

/** 重建失败的冷却表：键 = 库 + 日志根（**不含** changedFiles —— 重建是全量的）。 */
const rebuildCooldowns = new Map<string, { failure: string; at: number }>()

/** 冷却表的键。与刷新单飞的键同源，但刻意不含「只扫这些变更文件」。 */
function rebuildCooldownKey(input: {
  dbPath: string
  dshRoots: readonly string[]
  plainRoots: readonly SourceRoot[]
}): string {
  return [
    'rebuild',
    input.dbPath,
    [...input.dshRoots].sort().join('|'),
    input.plainRoots.map((root) => `${root.source}:${root.path}`).sort().join('|'),
  ].join('\u0000')
}

/** 清掉过期冷却项（进程可能见过很多临时库路径，别让它无界增长）。 */
function pruneRebuildCooldowns(now: number): void {
  for (const [key, entry] of rebuildCooldowns) {
    if (now - entry.at >= REBUILD_RETRY_COOLDOWN_MS) rebuildCooldowns.delete(key)
  }
}

/**
 * 单飞：键相同的调用共享同一个 Promise，跑完即从表里摘掉（下次重新跑）。
 *
 * ⚠️ 只共享**正在跑**的那一份，不做 TTL 缓存 —— 缓存的失效条件（日志又变了）
 *   正是最难判准的东西，而这里要解决的只是「并发重复劳动」。
 */
function singleFlight<T>(table: Map<string, Promise<T>>, key: string, run: () => Promise<T>): Promise<T> {
  const running = table.get(key)
  if (running !== undefined) return running
  const task = run().finally(() => {
    // 只有还是自己那一份时才删（否则会把后来者的任务摘掉）
    if (table.get(key) === task) table.delete(key)
  })
  table.set(key, task)
  return task
}

/**
 * 跑一轮增量入库（DSH 分帧 + 纯文本两路），并发请求共享同一份。
 *
 * 🚨 失败**不抛错**而是返回原因：调用方要靠 `locked` / `rebuild` 区分
 *   「库被占用（可读旧数据）」「重建时日志读取不完整（库仍可读）」
 *   与「库真的坏了（只能直扫）」。
 *
 * ★ 重建失败会进入冷却（见 `REBUILD_RETRY_COOLDOWN_MS`）：冷却期内直接返回
 *   上一次的失败原因，**不再跑一遍全量重建** —— 否则每次轮询都白等 73 秒。
 */
function refreshLocalDb(input: {
  dbPath: string
  dshRoots: readonly string[]
  plainRoots: readonly SourceRoot[]
  changedFiles?: readonly string[]
  onProgress?: ScanOptions['onProgress']
}): Promise<RefreshOutcome> {
  const key = [
    'refresh',
    input.dbPath,
    [...input.dshRoots].sort().join('|'),
    input.plainRoots.map((root) => `${root.source}:${root.path}`).sort().join('|'),
    input.changedFiles === undefined ? '*' : [...input.changedFiles].sort().join('|'),
  ].join('\u0000')

  return singleFlight(refreshFlights, key, async (): Promise<RefreshOutcome> => {
    // ★ 冷却：上一轮重建失败后，先不重复跑全量重建（见 REBUILD_RETRY_COOLDOWN_MS）。
    //   返回的仍是「本次没刷成」，调用方照旧读库里的旧数并如实提示。
    const cooldownKey = rebuildCooldownKey(input)
    pruneRebuildCooldowns(Date.now())
    const cooled = rebuildCooldowns.get(cooldownKey)
    if (cooled !== undefined) return { failure: cooled.failure, rebuild: true }

    try {
      if (input.dshRoots.length > 0) {
        await ingest({
          sessionsRoot: [...input.dshRoots],
          dbPath: input.dbPath,
          ...(input.changedFiles ? { changedFiles: [...input.changedFiles] } : {}),
          ...(input.onProgress ? { onProgress: input.onProgress } : {}),
        })
      }
      if (input.plainRoots.length > 0) {
        await ingestPlainSources({
          roots: input.plainRoots,
          dbPath: input.dbPath,
          ...(input.onProgress ? { onProgress: input.onProgress } : {}),
        })
      }
      // 刷新成功 ⇒ 之前那轮重建失败已经不再是当前状态，清掉冷却。
      rebuildCooldowns.delete(cooldownKey)
      return {}
    } catch (err) {
      const failure = msg(err)
      const rebuild = isRebuildIncompleteError(err)
      if (rebuild) rebuildCooldowns.set(cooldownKey, { failure, at: Date.now() })
      return { failure, locked: isLockError(err), ...(rebuild ? { rebuild: true } : {}) }
    }
  })
}

/**
 * 是不是「库被占用」这类**瞬时**失败。
 *
 * ⚠️ 认定要**保守**：只有明确的锁 / 忙错误才算。把「库损坏」误判成「被占用」
 *   会让页面永久显示旧数据（而且看起来一切正常），比降级慢得多的问题严重。
 *   `bun:sqlite` 给 `code = 'SQLITE_BUSY'|'SQLITE_LOCKED'`，
 *   `node:sqlite` 给 `errcode = 5|6`，两边都认。
 */
function isLockError(err: unknown): boolean {
  const detail = err as { code?: unknown; errcode?: unknown } | null
  const code = typeof detail?.code === 'string' ? detail.code : ''
  if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || code.startsWith('SQLITE_BUSY_')) return true
  if (detail?.errcode === 5 || detail?.errcode === 6) return true
  return /database (?:is|table is) locked|database is busy/i.test(msg(err))
}

/** 库里有没有任何事件（用于「库被占用但库是空的」这一种情况）。 */
function hasAnyEvent(db: Database): boolean {
  return db.query('SELECT 1 AS one FROM usage_event LIMIT 1').get() != null
}

/**
 * 时间序列的一个点（桶键 + 原始四项）。
 *
 * 提成具名类型是为了让上报库门面（`portal.ts`）能复用同一份补零实现，
 * 而不是各自返回一个形状相同但定义不同的匿名结构。
 */
export interface SeriesPointCounts {
  bucket: string
  counts: TokenCounts
}

/**
 * 给 SQL 路径的时间序列补零，规则与 `aggregate.ts` 的 `timeSeries()` 一致。
 *
 * ⚠️ 刻意**不重写**补零算法，而是构造一批「只有桶键」的占位记录喂给
 *   `timeSeries()` —— 这样补零逻辑只有一份实现，两条路径永远不会分叉。
 *   占位记录用零计数，因此对结果没有贡献，只是让 `timeSeries()` 知道
 *   有哪些桶存在。
 *
 * ★ 上报库（`portal.ts`）也调用本函数：部门趋势图与本机趋势图的
 *   「哪些桶存在」必须一致，否则两个页面的曲线形状会不一样。
 */
export function renderSeriesGaps(
  points: SeriesPointCounts[],
  granularity: 'day' | 'hour',
): SeriesPointCounts[] {
  if (points.length < 2) return points

  const byBucket = new Map(points.map((p) => [p.bucket, p.counts]))
  // 用桶键还原成最小可解析的时间戳，交给 timeSeries 生成连续区间
  const stamps = points.map((p) => bucketToTime(p.bucket, granularity)).filter((t) => t !== null)
  if (stamps.length < 2) return points

  // 占位记录：只有 time，usage 全零 —— 只为让 timeSeries 看到桶的存在
  const placeholders: UsageRecord[] = stamps.map((t, i) => ({
    // 占位记录永远进不了库、也不参与任何分组；来源取 dsh 只是「不引入新概念」。
    source: 'dsh',
    eventId: `placeholder:${i}`,
    sessionId: 'placeholder',
    seq: i,
    time: t,
    provider: '',
    model: '',
    cwd: null,
    turn: null,
    step: null,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      total: 0,
      calls: 0,
    },
  }))

  const skeleton = timeSeries(placeholders, granularity, true)
  return skeleton.map((p) => ({
    bucket: p.bucket,
    counts: byBucket.get(p.bucket) ?? zeroCounts(),
  }))
}

/** 桶键 → epoch ms（本地时区）。 */
function bucketToTime(bucket: string, granularity: 'day' | 'hour'): number | null {
  if (granularity === 'day') {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(bucket)
    if (!m) return null
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime()
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})$/.exec(bucket)
  if (!m) return null
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4])).getTime()
}

function zeroCounts(): TokenCounts {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, calls: 0 }
}

/**
 * `GroupRow.metrics` 的占位值。
 *
 * 🚨 这里刻意返回全零而不是真实指标：`GroupRow` 结构要求 `metrics` 字段，
 *   但**公式必须由 `shared/src/metrics.ts` 计算**（铁律 1）。
 *   调用方拿到 `counts` 后应自行 `derive(counts)`。
 *   若在 core/db 里算一遍，就出现了第二个口径实现。
 */
function derivePlaceholder(): GroupRow['metrics'] {
  return {
    cacheHitRate: 0,
    cacheShareOfTotal: 0,
    avgTokensPerCall: 0,
    avgOutputPerCall: 0,
    cacheLeverage: 0,
  }
}

/**
 * 打开一个长期持有的库连接（供本地服务复用）。
 *
 * 与服务端缓存配合：连接只开一次，避免每个请求都付一次
 * 打开 + PRAGMA 的成本。
 */
export function openStatsDb(dbPath: string): Database {
  return openDatabaseForIngest(dbPath)
}

/**
 * 删除本地库（`ai-token --reset-db`）。库不存在时静默成功。
 *
 * ⚠️ **Windows 上 `close()` 之后文件句柄不会立即释放** —— SQLite 的
 *   WAL / 共享内存映射仍挂在进程上，紧接着 `unlink` 会抛
 *   `EBUSY: resource busy or locked`。这与 `state.ts` 里 `resetState()`
 *   的处境不同（那是纯文件写入，没有 mmap），所以那里不需要重试。
 *
 * 因此这里是 **async** 并把重试之间**真正让出事件循环**（`await sleep`）——
 * 同步的紧凑重试在同一个 tick 里跑完，句柄根本没机会释放，实测必然失败。
 *
 * 删除顺序是「先 WAL/SHM、后主库」：先移除附属文件能显著提高主库的
 * 删除成功率。附属文件删不掉不影响正确性（SQLite 下次打开会自行处理），
 * 但**主库删不掉必须抛错** —— 否则用户以为重置成功、实际仍在读旧数据。
 */
export async function resetDb(dbPath: string): Promise<void> {
  const targets = [`${dbPath}-wal`, `${dbPath}-shm`, dbPath] as const

  for (const target of targets) {
    const isPrimary = target === dbPath
    let lastErr: unknown = null

    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        rmSync(target, { force: true })
        lastErr = null
        break
      } catch (err) {
        lastErr = err
        // 让出事件循环：Windows 需要真实的时间流逝才能回收 mmap 句柄
        await sleep(20)
      }
    }

    // 主库删不掉必须让调用方知道（重置没生效 ≠ 重置成功）
    if (lastErr !== null && isPrimary) throw lastErr
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 读水位线（供测试与诊断）。 */
export { readWatermarks }

/** 解析具名周期为时间窗 —— 与 CLI `--period` 是同一个函数。 */
export function resolveWindow(period?: string): ReturnType<typeof resolveRange> {
  return resolveRange(period ? { period } : {})
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
