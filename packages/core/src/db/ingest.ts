/**
 * 增量入库 —— 把「扫描本地会话日志」变成「只处理新增部分并写库」。
 *
 * ## 核心复用：不重写扫描逻辑
 *
 * 入库直接调用 `scanner.ts` 的 `scanIncremental()`，**水位线判定与解析
 * 全部复用**，本文件只做两件事：
 *
 * 1. 从库里读出水位线，适配成 scanner 要的 `WatermarkLookup`
 * 2. 把产出的 records 写进库，并在**同一个事务**里推进水位线
 *
 * ⚠️ 为什么必须复用而不是另写一套：两套实现会随时间漂移，
 *   导致「增量入库的结果 ≠ 全量扫描的结果」—— 这是最难查的一类口径 bug。
 *   `scanIncremental` 内部与 `scanAll` 共用 `collectEvents()`，天然保证一致。
 *
 * ## 幂等：靠 `event_id` 主键，不靠水位线的精确性
 *
 * 入库用 `INSERT OR IGNORE`，冲突即跳过。因此以下情况全部安全：
 *
 * | 情况 | 结果 |
 * |---|---|
 * | 库比日志旧（崩在事务提交前） | 重扫，主键去重 |
 * | 文件被截断重建 | 该文件全量重扫，主键去重 |
 * | 两个进程同时 ingest | `busy_timeout` 排队，主键去重 |
 * | 用户手工删了水位线 | 全量重扫，主键去重 |
 *
 * 这是「宁可重扫，不可漏扫」的落点 —— 与 `report` 子命令的崩溃安全策略同源。
 */

import type { Database } from './driver.js'
import { Buffer } from 'node:buffer'
import { existsSync } from 'node:fs'
import { basename, dirname } from 'node:path'

import { scanIncremental, listSessionFiles, listSessionFilesFromPaths, sessionLogVersion, SESSION_SCAN_REVISION,
  sessionsRootList, type ScanOptions, type FileCursor, type WatermarkLookup,
  type IncompleteFile, type IncompleteFileReason, type SessionsRootInput } from '../scanner.js'
import type { ScanDiagnostics, SessionMeta, UsageRecord } from '../types.js'
import type { WireTokenRecord } from '@ai-token-report/shared'
import { portalDialect, type PortalStore } from './portal-db.js'
import { openDb, ensureSchema, needsRebuild, rebuildSchema, EVENT_TABLE, DB_SCHEMA_VERSION } from './schema.js'
import { PORTAL_SOURCE_DEFAULT } from './portal-schema-v9.js'

/** 一次 ingest 的结果。 */
export interface IngestResult {
  /** 本轮真正新插入库的记录数（已扣除重复）。 */
  inserted: number
  /** 因 `event_id` 冲突被跳过的记录数。 */
  duplicates: number
  /** 本轮解压的日志文件数（L1 未变的文件不计入，值为 0 表示走了纯热路径）。 */
  filesScanned: number
  /** L1 跳过的文件数（字节数未变，零解压）。 */
  skippedUnchanged: number
  /** 本次 ingest 的诊断（供 `/api/local/stats/diagnostics` 展示）。 */
  diagnostics: ScanDiagnostics
  /** 本次 ingest 耗时（毫秒）。 */
  elapsedMs: number
  /** ingest 完成时刻。 */
  ingestedAt: number
  /** 本轮真正读取的压缩字节数，热态应为 0。 */
  bytesRead: number
  /**
   * 配置里给了、但**目录不存在**因而被跳过的会话日志根。
   *
   * 必须带出去而不是静默吞掉：「我加了一个 home 数字没变」既可能是正确的
   * 镜像去重，也可能是那个根根本读不到 —— 使用者要能分辨这两者。
   */
  missingRoots: string[]
}

export interface IngestOptions {
  /**
   * 会话日志根。**一组**（同一台机器上并存多套 DSH）或单个（兼容老调用点）。
   *
   * 多根时按 `event_id` 主键天然去重：同名会话在多处的镜像副本只入库一次。
   */
  sessionsRoot: SessionsRootInput
  /** 实际上库路径（已由调用方解析）。 */
  dbPath: string
  /** 进度回调（长扫描时给页面/终端反馈）。 */
  onProgress?: ScanOptions['onProgress']
  /** 已打开的库连接。传入时复用，不关闭。 */
  db?: Database
  /** 文件监听器报告的具体日志路径；缺省完整扫描，空数组不扫描。 */
  changedFiles?: string[]
}

/**
 * 执行一轮增量入库。
 *
 * ## 事务边界：**数据与水印必须原子**
 *
 * 顺序是「写数据 → 推水位线」，且**都在同一个事务里**：
 *
 * - 事务提交前崩溃 ⇒ 数据与水印都没变 ⇒ 下一轮重扫 ⇒ 主键去重 ⇒ 安全
 * - 事务提交后崩溃 ⇒ 数据与水印都已生效 ⇒ 无需重扫 ⇒ 安全
 *
 * 🚨 绝不可拆成两个事务：若数据先提交、水位线后提交而中间崩溃，
 *   下一轮会重扫并靠主键去重（只是慢一点，仍安全）；
 *   但**若水位线先提交、数据后提交而中间崩溃，那批数据就永久丢了** ——
 *   水位线说「这批已处理」，而库里根本没有。所以顺序与原子性都不能动。
 */
export async function ingest(options: IngestOptions): Promise<IngestResult> {
  const started = Date.now()
  const ownsDb = options.db === undefined

  // ★ 先把**不存在**的根摘掉再扫描。
  //   重建分支用 `strictErrors: true`（宁可整轮失败也不写半份数据），而多根里
  //   任何一个暂时不存在的 home（外接盘没插、第三方客户端刚卸载）都会让
  //   **每一轮重建永久失败**；本地库是日志的派生物，为它卡住划不来。
  //   缺失的根不静默：由 `missingRoots` 带出去展示。
  const presentRoots: string[] = []
  const missingRoots: string[] = []
  for (const root of sessionsRootList(options.sessionsRoot)) {
    if (existsSync(root)) presentRoots.push(root)
    else missingRoots.push(root)
  }

  const db = options.db ?? openDatabaseForIngest(options.dbPath)

  try {
    // 本地扫描策略更新只允许重建日志的派生库，不能误触 portal 的唯一副本。
    if (db.query<{ user_version: number }>('PRAGMA user_version').get()?.user_version !== DB_SCHEMA_VERSION) {
      throw new Error('日志增量采集只接受本地 v3 数据库，拒绝修改上报库')
    }
    ensureLocalCursorSchema(db)
    ensureLocalScanSchema(db)
    let files = options.changedFiles === undefined
      ? await listSessionFiles(presentRoots)
      : await listSessionFilesFromPaths(presentRoots, options.changedFiles)
    const revisionChanged = db.query<{ revision: number }>('SELECT revision FROM local_scan_meta WHERE id = 1').get()?.revision !== SESSION_SCAN_REVISION
    let sources = changedScanSources(db, files)
    const reset = (revisionChanged && (countEvents(db) > 0 ||
      db.query('SELECT 1 FROM file_watermark LIMIT 1').get() != null)) || sources.some(source => source.previous !== undefined)
    if (reset) {
      // 先完整解析、后在写事务里替换。扫描失败时旧缓存仍在，不留下半重建的数字。
      files = await listSessionFiles(presentRoots, { strictErrors: true })
      sources = scanSources(files).map(source => ({ ...source, previous: undefined }))
    }
    const watermarks: WatermarkLookup = reset ? {
      sizeOf: () => undefined, frameCountOf: () => undefined, lastSeqOf: () => undefined,
    } : readWatermarks(db, options.changedFiles === undefined ? undefined : files)

    const scan = await scanIncremental(presentRoots, {
      watermarks,
      sessionFiles: files,
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    })
    if (reset && (scan.diagnostics.filesFailed > 0 || scan.diagnostics.framesFailed > 0 ||
      scan.files.some(file => file.cursor?.byteOffset !== file.size))) {
      throw rebuildIncompleteError(scan.incompleteFiles)
    }

    // 完全未变化时不产生任何写事务，也不改诊断时间戳。
    // 读取本地快照不应导致跨进程缓存误判为「又有了新数据」。
    if (!reset && !revisionChanged && sources.length === 0 && scan.records.length === 0 &&
      !scan.files.some((f) => f.changed) && scan.diagnostics.filesFailed === 0) {
      return { inserted: 0, duplicates: 0, filesScanned: 0, skippedUnchanged: scan.skippedUnchanged,
        diagnostics: scan.diagnostics, elapsedMs: Date.now() - started, ingestedAt: Date.now(),
        bytesRead: scan.bytesRead, missingRoots }
    }

    // ── 单事务：写数据 + 推水位线 + 更新诊断 ──────────────────────────
    const insert = db.prepare(
      `INSERT OR IGNORE INTO ${EVENT_TABLE}
       (event_id, session_id, seq, ts, provider, model, cwd, source,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        reasoning_tokens, turn, step)
       VALUES ($eventId, $sessionId, $seq, $ts, $provider, $model, $cwd, $source,
               $input, $output, $cacheRead, $cacheWrite,
               $reasoning, $turn, $step)`,
    )
    const upsertFile = db.prepare(
      `INSERT INTO file_watermark
       (file_path, session_id, size, frame_count, mtime_ms, first_seen_ms, updated_at_ms)
       VALUES ($path, $sessionId, $size, $frameCount, $mtime, $firstSeen, $now)
       ON CONFLICT(file_path) DO UPDATE SET
         size = excluded.size,
         frame_count = excluded.frame_count,
         mtime_ms = excluded.mtime_ms,
         updated_at_ms = excluded.updated_at_ms`,
    )
    const upsertCursor = db.prepare(
      `INSERT INTO local_file_cursor
       (file_path, byte_offset, frame_count, observed_size, file_identity, cwd, watermark_updated_at_ms)
       VALUES ($path, $offset, $frames, $size, $identity, $cwd, $now)
       ON CONFLICT(file_path) DO UPDATE SET
         byte_offset = excluded.byte_offset, frame_count = excluded.frame_count,
         observed_size = excluded.observed_size, file_identity = excluded.file_identity,
         cwd = excluded.cwd, watermark_updated_at_ms = excluded.watermark_updated_at_ms`,
    )
    // cwd 只在非空时覆盖 —— 增量块常没有 session 首行，
    // 用 null 冲掉已知值会让「按项目统计」在增量路径上退化成 (unknown)。
    const upsertSession = db.prepare(
      `INSERT INTO session_state (session_id, last_seq, cwd, updated_at_ms)
       VALUES ($sessionId, $lastSeq, $cwd, $now)
       ON CONFLICT(session_id) DO UPDATE SET
         last_seq = MAX(session_state.last_seq, excluded.last_seq),
         cwd = COALESCE(excluded.cwd, session_state.cwd),
         updated_at_ms = excluded.updated_at_ms`,
    )

    const now = Date.now()
    let inserted = 0
    let duplicates = 0
    // 每会话本轮的 max seq，事务里一次性推进（取 max，天然不回退）
    const lastSeqBySession = new Map<string, number>()
    // 每会话本轮解析出的 cwd（非空才记）
    const cwdBySession = new Map<string, string>()
    for (const file of scan.files) {
      if (!file.changed || file.cursor?.cwd == null) continue
      cwdBySession.set(file.sessionId, file.cursor.cwd)
      // 只有 session 首行、还没有 usage 的会话也要保存 cwd：后续新增分段文件
      // 的定向扫描不会重读首文件。-1 保证首条合法 seq=0 仍可通过 L3。
      lastSeqBySession.set(file.sessionId, watermarks.lastSeqOf(file.sessionId) ?? -1)
    }

    const commit = () => db.transaction(() => {
      if (reset) {
        // 不转换旧 seq：旧格式与新格式并非同一编号空间，只能从权威日志重建。
        // DELETE 会使本地 rollup 触发器失效，下一次汇总会完整重算附属索引。
        db.exec(`DELETE FROM ${EVENT_TABLE}; DELETE FROM file_watermark; DELETE FROM session_state;
          DELETE FROM ingest_run; DELETE FROM local_file_cursor; DELETE FROM local_scan_source`)
      }
      for (const rec of scan.records) {
        // bun:sqlite 的 run() 返回 { changes, lastInsertRowid }，
        // changes=0 即被主键冲突忽略 —— 这是去重的唯一判据。
        const res = insert.run({
          $eventId: rec.eventId,
          $sessionId: rec.sessionId,
          $seq: rec.seq,
          $ts: rec.time,
          $provider: rec.provider,
          $model: rec.model,
          $cwd: rec.cwd,
          // 来源由解析阶段决定（每条记录自带），不是「这次跑了哪些来源」——
          // 后者在混合来源的一轮里会把 Codex 的记录写成 dsh。
          $source: rec.source,
          $input: rec.usage.input,
          $output: rec.usage.output,
          $cacheRead: rec.usage.cacheRead,
          $cacheWrite: rec.usage.cacheWrite,
          $reasoning: rec.usage.reasoning,
          $turn: rec.turn,
          $step: rec.step,
        })
        if (res.changes > 0) inserted++
        else duplicates++

        const prev = lastSeqBySession.get(rec.sessionId)
        if (prev === undefined || rec.seq > prev) lastSeqBySession.set(rec.sessionId, rec.seq)
        if (rec.cwd) cwdBySession.set(rec.sessionId, rec.cwd)
      }

      // L3 水位线：取本轮各会话的最大 seq。即使本轮无新记录也要写 ——
      // 文件水位线（L1/L2）仍然需要推进，否则每轮都会重扫。
      for (const [sessionId, lastSeq] of lastSeqBySession) {
        upsertSession.run({
          $sessionId: sessionId,
          $lastSeq: lastSeq,
          $cwd: cwdBySession.get(sessionId) ?? null,
          $now: now,
        })
      }

      for (const f of scan.files) {
        if (!f.changed) continue
        upsertFile.run({
          $path: f.filePath,
          $sessionId: f.sessionId,
          $size: f.size,
          $frameCount: f.frameCount,
          $mtime: f.mtimeMs,
          // 冲突更新本就不覆盖 first_seen_ms，无需为它再全量读一次文件表。
          $firstSeen: now,
          $now: now,
        })
        if (f.cursor) {
          upsertCursor.run({ $path: f.filePath, $offset: f.cursor.byteOffset, $frames: f.cursor.frameCount,
            $size: f.cursor.observedSize, $identity: f.cursor.fileIdentity, $cwd: f.cursor.cwd ?? null, $now: now })
        }
      }

      writeRunStats(db, {
        now,
        insertedTotal: countEvents(db),
        diagnostics: scan.diagnostics,
      })
      if (revisionChanged) db.query('INSERT OR REPLACE INTO local_scan_meta (id, revision) VALUES (1, ?)').run([SESSION_SCAN_REVISION])
      for (const source of sources) {
        db.query('INSERT OR REPLACE INTO local_scan_source (session_dir, file_path) VALUES (?, ?)').run([source.dir, source.filePath])
      }
    })

    try {
      commit()
    } finally {
      // 事务失败同样必须释放语句：调用方可能持有连接继续重试，不能遗留写句柄。
      insert.finalize()
      upsertFile.finalize()
      upsertSession.finalize()
      upsertCursor.finalize()
    }

    return {
      inserted,
      duplicates,
      filesScanned: scan.diagnostics.filesScanned,
      skippedUnchanged: scan.skippedUnchanged,
      diagnostics: scan.diagnostics,
      elapsedMs: Date.now() - started,
      ingestedAt: now,
      bytesRead: scan.bytesRead,
      missingRoots,
    }
  } finally {
    // 只关闭自己打开的连接；外部传入的由调用方管理
    if (ownsDb) db.close()
  }
}

/**
 * 「重建时日志读取不完整」的错误码。
 *
 * ★ 调用方（`db/stats.ts`）靠它把这种失败与「库被占用 / 写失败 / 库损坏」区分开：
 *   前者是**日志侧**问题，库本身可读（数据只是没刷新）；后者才可能需要直扫。
 *   靠错误文案做判断会在改一次措辞时静默失效。
 */
export const LOCAL_REBUILD_INCOMPLETE = 'LOCAL_REBUILD_INCOMPLETE'

/** 这个错误是不是「重建时日志读取不完整」（见 {@link LOCAL_REBUILD_INCOMPLETE}）。 */
export function isRebuildIncompleteError(error: unknown): boolean {
  return (error as { code?: unknown } | null | undefined)?.code === LOCAL_REBUILD_INCOMPLETE
}

/** 没读完整的原因 → 给人看的短语（只用于错误文案，不影响任何判定）。 */
const INCOMPLETE_REASON_TEXT: Record<IncompleteFileReason, string> = {
  stat: '无法读取文件信息',
  read: '无法读取文件内容',
  frames: '有坏帧',
  tail: '尾部有未写完的帧',
}

/**
 * 重建失败的错误。
 *
 * 🚨 必须带出**读不完整的文件路径**：只给一句「日志尚未完整读取」时，排查者
 *   只能把全部日志逐文件解码一遍才能定位（本机实测 1352 个文件 / 831 MB）。
 *   最多列 3 个（面板红字要能读），其余只报个数。
 */
function rebuildIncompleteError(files: readonly IncompleteFile[]): Error {
  const shown = files.slice(0, 3).map((file) => {
    const reasons = file.reasons.map((reason) => INCOMPLETE_REASON_TEXT[reason]).join('、')
    return `${file.filePath}（${reasons}）`
  })
  const suffix = files.length === 0 ? ''
    : files.length > 3 ? `：${shown.join('；')}；等共 ${files.length} 个文件`
    : `：${shown.join('；')}`
  const error = new Error(`日志尚未完整读取，本地统计缓存重建已延后，原缓存保留${suffix}`)
  ;(error as Error & { code: string }).code = LOCAL_REBUILD_INCOMPLETE
  return error
}

/**
 * 打开库并保证 schema 就绪（含版本不符时重建）。
 *
 * ★ **任何失败都降级为「重建」而不是抛错** ——
 *   本地库是日志的派生物，坏了重建只多花一次全量扫描；
 *   而抛错会让本地页白屏、CLI 直接失败，代价大得多。
 *   这与仓库既定的「解析失败要降级不要抛错」一致。
 */
export function openDatabaseForIngest(dbPath: string): Database {
  const db = openDb(dbPath)
  let portal: boolean
  try {
    portal = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'portal_identity_state'").get() != null
  } catch (error) {
    db.close()
    throw error
  }
  // 必须在版本自愈及其 catch 外拒绝；先重建再检查版本已经来不及保护唯一副本。
  if (portal) {
    db.close()
    throw new Error('本地日志采集拒绝打开部门上报库；上报库是唯一副本，不可重建')
  }
  try {
    if (needsRebuild(db)) rebuildSchema(db)
    else ensureSchema(db)
  } catch {
    // 建表/读版本失败说明文件已损坏（如被写坏、磁盘错误）：
    // 丢表重建是唯一能自愈的路径。
    rebuildSchema(db)
  }
  return db
}

/**
 * 打开**服务端上报库**的 SQLite 后端：schema 版本不符时**抛错，绝不重建**。
 *
 * ★ 实现只有一份 —— 从 `portal-db.ts` re-export `openPortalSqlite`。
 *   这里曾经有过第二份「版本闸门」实现（与 `openPortalSqlite` 逐字重复）：
 *   两份闸门必然各自演化，而它们分歧的表现是「某条路径开始静默重建上报库」，
 *   那是**全员历史用量永久消失**级的故障。所以绝不留下第二份。
 *
 * ⚠️ 名字保留是兼容需要（`packages/server/test/e2e-ingest.ts` 等在用）。
 *   新代码请优先用异步门面 `openPortalStore()` / `openPortalStats()` ——
 *   只有它们认 MySQL 后端。
 *
 * 为什么与 `openDatabaseForIngest` 不同：本机库是日志的派生物（坏了重建，
 * 代价是重扫一次）；上报库是全员数据的**唯一副本**（客户端投递成功后已清掉
 * 自己的 pending），删掉无从恢复。详见 `portal-db.ts` 的模块注释。
 */
export { openPortalSqlite as openPortalDb } from './portal-db.js'

/**
 * 记录「最近一次落库时刻」，供部门看板显示**数据是什么时候到的**。
 *
 * ## 为什么不新建一列 / 一张表
 *
 * 🚨 上报库的 schema **不能动**：`openPortalStore()` 在版本不符时会抛错而
 *   不重建（它是全员数据的唯一副本），所以任何一次 schema 变更都会让
 *   现网的上报库直接打不开。`ingest_run` 表本来就在 schema 里
 *   （本机库用它存扫描诊断），上报库这边它是空的 —— 复用它**不产生任何
 *   版本变更**。
 *
 * ⚠️ 冲突分支**只更新 `last_ingest_ms`**，其余列一律不动：
 *   本机库的 `writeRunStats()` 往同一行写的是扫描诊断，若这里顺手覆盖
 *   那些列，本机页面的诊断信息会被清零。
 *
 * ## 两种后端
 *
 * ★ SQL 由 `dialect.render()` 生成：SQLite 是 `ON CONFLICT(id) DO UPDATE SET
 *   last_ingest_ms = excluded.last_ingest_ms`，MySQL 是
 *   `AS new ON DUPLICATE KEY UPDATE last_ingest_ms = new.last_ingest_ms`。
 *   一套模板、两种方言，不存在第二份 upsert 语句。
 *
 * ⚠️ 列清单必须把 `event_types_json` / `providers_json` **显式写全**：
 *   SQLite 侧它们有 `DEFAULT '{}'` / `DEFAULT '[]'`，而 MySQL 侧的 DDL
 *   没有默认值且是 `NOT NULL` —— 靠默认值会在 MySQL 上报
 *   `Field 'event_types_json' doesn't have a default value`。
 *   显式填的字面量与 SQLite 的默认值刻意相同，两种后端的行完全一致。
 */
export async function recordIngestMoment(store: PortalStore, at: number = Date.now()): Promise<void> {
  const dialect = portalDialect(store.kind)
  const sql = dialect.render({
    table: 'ingest_run',
    columns: [
      'id',
      'last_ingest_ms',
      'last_scan_events',
      'total_events_ingested',
      'mismatch_count',
      'files_failed',
      'frames_failed',
      'frames_ok',
      'usage_events',
      'assistant_without_usage',
      'retry_started',
      'retry',
      'attempts',
      'missing_provider',
      'files_scanned',
      'event_types_json',
      'providers_json',
    ],
    // ⚠️ `values` 里**不要自己加括号**：`dialect.render()` 已经写了
    //   `VALUES (...)`，再加一层会变成 `VALUES ((1, ...))` —— SQLite 会报
    //   「1 values for 17 columns」这种看不出所以然的错误。
    values: "1, $now, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, '{}', '[]'",
    keyColumn: 'id',
    assignments: [`last_ingest_ms = ${dialect.incoming}.last_ingest_ms`],
  })

  await store.run(sql, { $now: at })
}

/**
 * 读取库内记录总数（诊断用）。
 *
 * ⚠️ 用 `db.query().get()` 的短生命周期形式而不是长期持有 `prepare()`：
 *   前者由 bun:sqlite 内部管理，不会留下阻止 `close()` 释放句柄的语句。
 */
export function countEvents(db: Database): number {
  const row = db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM ${EVENT_TABLE}`).get()
  return row?.c ?? 0
}

/**
 * 只在本地 ingest 建附属光标表，不更改共享 schema / user_version。
 * 上报库从不调用本函数；旧客户端也可继续读取原来的 file_watermark。
 */
function ensureLocalCursorSchema(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS local_file_cursor (
    file_path TEXT PRIMARY KEY,
    byte_offset INTEGER NOT NULL,
    frame_count INTEGER NOT NULL,
    observed_size INTEGER NOT NULL,
    file_identity TEXT NOT NULL,
    cwd TEXT,
    watermark_updated_at_ms INTEGER NOT NULL
  )`)
}

/** 来源策略是本地派生状态，不修改共享 schema 的 user_version，更不会在 portal 建表。 */
function ensureLocalScanSchema(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS local_scan_meta (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS local_scan_source (session_dir TEXT PRIMARY KEY, file_path TEXT NOT NULL)`)
}

function scanSources(files: readonly SessionMeta[]): { dir: string; filePath: string }[] {
  return files.filter(file => sessionLogVersion(basename(file.filePath)) !== null)
    .map(file => ({ dir: dirname(file.filePath), filePath: file.filePath }))
}

/** 只读受影响会话的来源标记；升级重编号时不能继续使用旧事件和旧会话最大 seq。 */
function changedScanSources(db: Database, files: readonly SessionMeta[]) {
  const sources = scanSources(files)
  const previous = new Map<string, string>()
  for (const dirs of watermarkBatches(sources.map(source => source.dir))) {
    for (const row of db.query<{ session_dir: string; file_path: string }>(
      `SELECT session_dir, file_path FROM local_scan_source WHERE session_dir IN (${dirs!.map(() => '?').join(',')})`,
    ).all(dirs)) previous.set(row.session_dir, row.file_path)
  }
  const selected = new Map(sources.map(source => [source.dir, source.filePath]))
  const obsolete = new Map<string, string>()
  for (const ids of watermarkBatches(files.map(file => file.sessionId))) {
    for (const row of db.query<{ file_path: string }>(
      `SELECT f.file_path FROM file_watermark f WHERE f.session_id IN (${ids!.map(() => '?').join(',')})`,
    ).all(ids)) {
      const dir = dirname(row.file_path)
      if (sessionLogVersion(basename(row.file_path)) !== null && selected.has(dir) && selected.get(dir) !== row.file_path) {
        obsolete.set(dir, row.file_path)
      }
    }
  }
  // 旧 CLI 不认识 local_scan_source，仍可能重新写入旧格式。实际文件水位线也是来源证据。
  return sources.filter(source => previous.get(source.dir) !== source.filePath || obsolete.has(source.dir))
    .map(source => ({ ...source, previous: obsolete.get(source.dir) ?? previous.get(source.dir) }))
}

/**
 * 写诊断行（幂等覆盖单行）。
 *
 * ⚠️ 这里**只记「本轮增量」的计数**，而 `eventTypes` / `providersSeen` 是
 *   「本轮扫描所见」。若某一轮所有文件都被 L1 跳过（热态常态），
 *   本轮 `diagnostics` 全为 0 —— 直接覆盖会把上一轮有价值的诊断冲掉，
 *   页面上的「事件类型分布」会变成空。
 *
 *   因此对这几个**累加型**字段采用「本轮为 0 时保留旧值」的策略：
 *   热态轮次不会抹掉上一轮真实扫描得到的信息。
 *   `mismatch_count` 等则需要如实反映最近一次真实扫描，同样只在有扫描时更新。
 */
function writeRunStats(
  db: Database,
  input: { now: number; insertedTotal: number; diagnostics: ScanDiagnostics },
): void {
  const d = input.diagnostics
  // 本轮是否真的解压了文件。false ⇒ 是纯热态轮次，扫描类字段保留旧值。
  const didScan = d.filesScanned > 0 || d.totalEvents > 0

  const stmt = db.prepare(
    `INSERT INTO ingest_run
     (id, last_ingest_ms, last_scan_events, total_events_ingested,
      mismatch_count, files_failed, frames_failed, frames_ok, usage_events,
      assistant_without_usage, retry_started, retry, attempts, missing_provider,
      files_scanned, event_types_json, providers_json)
     VALUES (1, $now, $scanEvents, $ingestedTotal,
             $mismatch, $filesFailed, $framesFailed, $framesOk, $usageEvents,
             $noUsage, $retryStarted, $retry, $attempts, $missingProvider,
             $filesScanned, $eventTypes, $providers)
     ON CONFLICT(id) DO UPDATE SET
       last_ingest_ms = excluded.last_ingest_ms,
       total_events_ingested = excluded.total_events_ingested,
       -- 扫描类字段：仅在本轮确实扫描过时更新，否则保留旧值（见函数注释）
       last_scan_events = CASE WHEN $didScan THEN excluded.last_scan_events ELSE ingest_run.last_scan_events END,
       mismatch_count   = CASE WHEN $didScan THEN excluded.mismatch_count   ELSE ingest_run.mismatch_count   END,
       files_failed     = CASE WHEN $didScan THEN excluded.files_failed     ELSE ingest_run.files_failed     END,
       frames_failed    = CASE WHEN $didScan THEN excluded.frames_failed    ELSE ingest_run.frames_failed    END,
       frames_ok        = CASE WHEN $didScan THEN excluded.frames_ok        ELSE ingest_run.frames_ok        END,
       usage_events     = CASE WHEN $didScan THEN excluded.usage_events     ELSE ingest_run.usage_events     END,
       assistant_without_usage = CASE WHEN $didScan THEN excluded.assistant_without_usage ELSE ingest_run.assistant_without_usage END,
       retry_started    = CASE WHEN $didScan THEN excluded.retry_started    ELSE ingest_run.retry_started    END,
       retry            = CASE WHEN $didScan THEN excluded.retry            ELSE ingest_run.retry            END,
       attempts         = CASE WHEN $didScan THEN excluded.attempts         ELSE ingest_run.attempts         END,
       missing_provider = CASE WHEN $didScan THEN excluded.missing_provider ELSE ingest_run.missing_provider END,
       files_scanned    = CASE WHEN $didScan THEN excluded.files_scanned    ELSE ingest_run.files_scanned    END,
       event_types_json = CASE WHEN $didScan THEN excluded.event_types_json ELSE ingest_run.event_types_json END,
       providers_json   = CASE WHEN $didScan THEN excluded.providers_json   ELSE ingest_run.providers_json   END`,
  )

  stmt.run({
    $now: input.now,
    $scanEvents: d.totalEvents,
    $ingestedTotal: input.insertedTotal,
    $mismatch: d.totalTokenMismatches,
    $filesFailed: d.filesFailed,
    $framesFailed: d.framesFailed,
    $framesOk: d.framesOk,
    $usageEvents: d.usageEvents,
    $noUsage: d.assistantMessagesWithoutUsage,
    $retryStarted: d.retryStarted,
    $retry: d.retry,
    $attempts: d.attempts,
    $missingProvider: d.missingProvider,
    $filesScanned: d.filesScanned,
    // Map/Set 必须显式转换：JSON.stringify(new Map()) 得到 "{}"
    $eventTypes: JSON.stringify(Object.fromEntries(d.eventTypes)),
    $providers: JSON.stringify([...d.providersSeen].sort()),
    $didScan: didScan ? 1 : 0,
  })
  stmt.finalize()
}

/**
 * 从库读出水位线，适配成 `scanIncremental` 需要的查表接口。
 *
 * 全部一次查询取回后放内存 Map —— 避免在扫描循环里对每个文件各查一次库
 * （196 次往返会明显拖慢热路径）。
 */
export function readWatermarks(db: Database, scope?: readonly SessionMeta[]): Required<WatermarkLookup> {
  const files = new Map<string, { size: number; frameCount: number }>()
  const cursors = new Map<string, FileCursor>()
  const hasCursors = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'local_file_cursor'",
  ).get() != null
  // 光标与原水位线绑定：旧 CLI 推进了 file_watermark 后，旧光标不能继续使用。
  const filesSql = hasCursors
    ? `SELECT f.file_path, f.size, f.frame_count, c.byte_offset, c.file_identity, c.cwd
       FROM file_watermark f LEFT JOIN local_file_cursor c
       ON c.file_path = f.file_path AND c.observed_size = f.size
       AND c.frame_count = f.frame_count AND c.watermark_updated_at_ms = f.updated_at_ms`
    : 'SELECT f.file_path, f.size, f.frame_count, NULL AS byte_offset, NULL AS file_identity, NULL AS cwd FROM file_watermark f'
  for (const paths of watermarkBatches(scope?.map((f) => f.filePath))) {
    const sql = paths ? `${filesSql} WHERE f.file_path IN (${paths.map(() => '?').join(',')})` : filesSql
    for (const row of db
      .query<{ file_path: string; size: number; frame_count: number;
        byte_offset: number | null; file_identity: string | null; cwd: string | null }>(sql)
      .all(paths)) {
      files.set(row.file_path, { size: row.size, frameCount: row.frame_count })
      if (row.byte_offset !== null && row.file_identity !== null) {
        cursors.set(row.file_path, { byteOffset: row.byte_offset, frameCount: row.frame_count,
          observedSize: row.size, fileIdentity: row.file_identity, cwd: row.cwd })
      }
    }
  }

  const sessions = new Map<string, { lastSeq: number; cwd: string | null }>()
  for (const ids of watermarkBatches(scope?.map((f) => f.sessionId))) {
    const sql = 'SELECT session_id, last_seq, cwd FROM session_state' +
      (ids ? ` WHERE session_id IN (${ids.map(() => '?').join(',')})` : '')
    for (const row of db.query<{ session_id: string; last_seq: number; cwd: string | null }>(sql).all(ids)) {
      sessions.set(row.session_id, { lastSeq: row.last_seq, cwd: row.cwd })
    }
  }

  return {
    sizeOf: (p) => files.get(p)?.size,
    frameCountOf: (p) => files.get(p)?.frameCount,
    lastSeqOf: (s) => sessions.get(s)?.lastSeq,
    cwdOf: (s) => sessions.get(s)?.cwd,
    cursorOf: (p) => cursors.get(p),
  }
}

/**
 * 把一批已有记录直接写入库（用于从 `state.json` 的 pending 迁移，或测试造数）。
 *
 * 与 {@link ingest} 共用同一套列映射，因此两边写出的行结构必然一致。
 */
export function insertRecords(db: Database, records: UsageRecord[]): {
  inserted: number
  duplicates: number
} {
  // 🚨 这个函数**刻意不写 `source` 列**（上报库 v9 起已有这一列，不是没有）。
  //   它是本地库与上报库**共用**的种子/迁移入口，语义是「没有来源信息的历史数据」，
  //   落库默认值 'dsh' 正是那个事实。若这里也带 `source`，就会出现**第二条来源写入路径** ——
  //   它没有采集证据（不经 `scanPlainSources()` 的水位线与 `event_id` 幂等），
  //   于是「来源」这个维度会有一半的数据没法追溯是怎么来的。
  //   护栏：**显式**非 DSH 来源的记录被拒绝 —— 那种记录必须走采集路径
  //   （`ingest()` / `ingestPlainSources()`），不能在这里被悄悄写成默认的 'dsh'。
  //   `undefined` 放行：那是「老种子数据 / 测试夹具」的写法。
  const foreign = records.find((rec) => rec.source !== undefined && rec.source !== 'dsh')
  if (foreign !== undefined) {
    throw new Error(
      `insertRecords 只用于本地/上报库的种子数据（不含 source 列）；` +
        `来源 ${foreign.source} 的记录请走采集路径 ingest() / ingestPlainSources()`,
    )
  }
  const insert = db.prepare(
    `INSERT OR IGNORE INTO ${EVENT_TABLE}
     (event_id, session_id, seq, ts, provider, model, cwd,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      reasoning_tokens, turn, step)
     VALUES ($eventId, $sessionId, $seq, $ts, $provider, $model, $cwd,
             $input, $output, $cacheRead, $cacheWrite,
             $reasoning, $turn, $step)`,
  )
  let inserted = 0
  let duplicates = 0
  db.transaction(() => {
    for (const rec of records) {
      const res = insert.run({
        $eventId: rec.eventId,
        $sessionId: rec.sessionId,
        $seq: rec.seq,
        $ts: rec.time,
        $provider: rec.provider,
        $model: rec.model,
        $cwd: rec.cwd,
        $input: rec.usage.input,
        $output: rec.usage.output,
        $cacheRead: rec.usage.cacheRead,
        $cacheWrite: rec.usage.cacheWrite,
        $reasoning: rec.usage.reasoning,
        $turn: rec.turn,
        $step: rec.step,
      })
      if (res.changes > 0) inserted++
      else duplicates++
    }
  })
  // ⚠️ 必须 finalize：未 finalize 的 prepared statement 会让
  //   `db.close()` **不释放文件句柄**，之后 `rmSync` 该库文件会抛
  //   `EBUSY: resource busy or locked`（Windows 与 Linux 都会）。
  //   实测：不 finalize 时 `--reset-db` 永远失败。
  insert.finalize()
  return { inserted, duplicates }
}

// ─────────────────────────────────────────────────────────────
// 服务端上报落库（POST /api/v1/token-usage）
// ─────────────────────────────────────────────────────────────

/**
 * 落库用的上报记录 —— **刻意没有 `total_tokens`**。
 *
 * ⚠️ 这不是笔误：`usage_event` 表里压根没有 total 列（铁律 2 —— 库里不存
 *   派生口径，展示时的相加由 `shared/metrics.ts` 负责）。把该字段排除在
 *   类型之外，能让「服务端哪天顺手把客户端上报的 total 当权威值存下来」
 *   这件事**在编译期就不可能发生**。
 */
export type IngestRecord = Omit<WireTokenRecord, 'total_tokens'>

/**
 * 上报方的归属身份。
 *
 * ★ 这三个值**只可能来自服务端的凭证表**（`Authorization` 头里的 token
 *   查表得出），绝不用客户端在 body 里自称的 `client.userName` 覆盖 ——
 *   否则任何人改一下本地配置就能以他人名义上报。
 */
export interface EventOwner {
  /** 保留旧 user_id 的姓名快照语义；v5 稳定归属使用 memberId。 */
  userId: string
  /** 展示用姓名。当前与 `userId` 同值，分开是为了将来一人多 token 时能只改一处。 */
  userName?: string | null
  /**
   * 上报当时客户端自己填的分组文本快照。
   *
   * ⚠️ 它**不参与归属**：谁属于哪些分组由 `member_group_assignments` 决定，
   *   快照只是「当时他填的是哪个分组」的历史痕迹，改名改组之后仍可追溯。
   */
  groupName?: string | null
  /** v5 归属只接受服务端解析出的稳定 ID；旧造数与本地路径仍可空。 */
  memberId?: string | null
  tokenId?: string | null
  receivedAtMs?: number | null
}

/**
 * 把一批**服务端已鉴权**的上报记录写入库，并带上归属。
 *
 * ## 与 `insertRecords` / `ingest` 的关系
 *
 * 三者共用同一张表、同一套列映射与同一个幂等键（`event_id`），区别只在数据来源：
 *
 * | 函数 | 来源 | 归属列 | 后端 |
 * |---|---|---|---|
 * | `ingest` | 本机会话日志增量扫描 | 不写（NULL） | 同步 SQLite |
 * | `insertRecords` | 已有的 `UsageRecord`（迁移 / 造数） | 不写（NULL） | 同步 SQLite |
 * | **本函数** | **HTTP 上报（插件 / CLI）** | **写入鉴权得到的归属** | **两种（`PortalStore`）** |
 *
 * ★ 收 `PortalStore` 而不是 `Database`：部门服务端可能连 MySQL，
 *   而本机库（`ingest` / `insertRecords`）**恒为同步 SQLite** —— 那条边界
 *   是类型级的，见 `portal-db.ts` 的模块注释。
 *
 * ## 幂等与归属的先后
 *
 * 使用普通 INSERT，只捕获 event_id 主键重复；其余外键与约束错误回滚整批。
 * 不能使用 IGNORE，否则无效归属会被误认为已成功投递。
 *
 * ⚠️ 由此得到一个必须知道的语义：**同一条记录被两个上报方上报时，
 *   归属以先到的那条为准** —— 后到的因为主键冲突整行都不写，自然不会覆盖归属。
 *   这正是我们要的：插件与 CLI 可以在同一台机器上同时上报而无需协调。
 *
 * 返回的 `inserted` / `duplicates` 直接对应上报响应里的
 * `accepted` / `duplicates`（见 `shared/src/protocol.ts` 的 `IngestResponse`）。
 */
export async function insertAttributedRecords(
  store: PortalStore,
  records: IngestRecord[],
  owner: EventOwner,
): Promise<{ inserted: number; duplicates: number }> {
  return store.transaction((tx) => insertAttributedRecordsInTransaction(tx, records, owner))
}

/** 具体变更通常只有一两个文件；批量导入也不能超过 SQLite 的参数数量上限。 */
function watermarkBatches(values: string[] | undefined): (string[] | undefined)[] {
  if (values === undefined) return [undefined]
  const unique = [...new Set(values)]
  const batches: string[][] = []
  for (let i = 0; i < unique.length; i += 200) batches.push(unique.slice(i, i + 200))
  return batches
}

/** 调用方已开启事务时使用，让撤权重验与整批事件写入共享同一把锁。 */
export async function insertAttributedRecordsInTransaction(
  store: PortalStore,
  records: IngestRecord[],
  owner: EventOwner,
): Promise<{ inserted: number; duplicates: number }> {
  if (store.kind === 'mysql') {
    // 非严格模式会先截断 VARCHAR 再判主键，超长新事件可能被误报为历史重复。
    // 必须在实际事务连接内检查，检查连接池里随机另一条连接没有意义。
    const mode = await store.get<{ mode: string }>('SELECT @@SESSION.sql_mode AS mode')
    if (!/(?:^|,)(STRICT_ALL_TABLES|STRICT_TRANS_TABLES)(?:,|$)/.test(mode?.mode ?? '')) {
      throw new Error('MySQL 上报事务要求 STRICT_ALL_TABLES 或 STRICT_TRANS_TABLES，拒绝可能截断原始事件的写入')
    }
  }
  let inserted = 0
  let duplicates = 0
  const identity = [owner.userId, owner.userName ?? owner.userId, owner.groupName ?? null]
  const attribution = [owner.memberId ?? null,
    owner.tokenId ?? null, owner.receivedAtMs ?? null]

  async function writeBatch(rows: AttributedValues[]): Promise<void> {
    // 多行失败先撤销整个块，再逐条确认幂等。不能把「请求数 - changes」当重复，
    // 也不能预查已有 event_id 后跳过 INSERT：那会绕过原有字段/FK/CHECK 的校验。
    // 保存点覆盖 SQLite FAIL 触发器可能留下的前半块，避免重试误报为旧重复。
    if (rows.length > 1) await store.exec('SAVEPOINT atr_usage_batch')
    try {
      // 大块使用位置绑定，避免 SQLite 为数千个具名参数查索引及反复复制对象。
      // undefined 仍由 driver.ts / mysql.ts 统一归一为 null，不能在这里另建规则。
      const result = await store.run(attributedInsertSql(rows.length), rows.flat())
      if (result.changes !== rows.length) throw new Error('上报 INSERT 写入事件数与请求数不符，拒绝确认投递')
      if (rows.length > 1) await store.exec('RELEASE SAVEPOINT atr_usage_batch')
      inserted += rows.length
    } catch (error) {
      if (rows.length > 1) {
        // 回滚失败时直接上抛，由外层事务终止；不能在状态不明的连接上继续确认投递。
        await store.exec('ROLLBACK TO SAVEPOINT atr_usage_batch')
        await store.exec('RELEASE SAVEPOINT atr_usage_batch')
      }
      if (!isEventIdDuplicate(store, error)) throw error
      if (rows.length === 1) { duplicates++; return }
      // 只对含重复的块回退逐行。全量重投时二分会产生近 2N 次失败 INSERT，
      // 逐行回退则只多一次块失败，避免 CLI/插件同时上报把幂等路径放大成瓶颈。
      for (const row of rows) await writeBatch([row])
    }
  }

  let rows: AttributedValues[] = []
  let bytes = 0
  // SQLite 无网络往返，使用小块保持兼容旧参数上限；MySQL 加大块减少往返。
  const batchRows = store.kind === 'mysql' ? 200 : 40
  for (const rec of records) {
    const values: AttributedValues = [rec.event_id, rec.session_id, rec.seq, rec.ts,
      rec.provider, rec.model, rec.cwd, ...identity,
      rec.input_tokens, rec.output_tokens, rec.cache_read_tokens, rec.cache_write_tokens,
      rec.reasoning_tokens, rec.turn, rec.step, ...attribution,
      // ★ v9：来源。缺省（老客户端 / 本地造数）按 `dsh` 落库 —— v9 之前只有
      //   DSH 上报过，所以这是**事实**而不是猜测；显式写 NULL 会被 NOT NULL 拒掉。
      rec.source ?? PORTAL_SOURCE_DEFAULT]
    // 字符串按 UTF-8 字节计算，额外预留占位符和协议开销；只保留当前块的绑定值。
    const rowBytes = values.reduce<number>((sum, value) =>
      sum + (typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 8) + 24, 0)
    if (rows.length > 0 && (rows.length >= batchRows || bytes + rowBytes > ATTRIBUTED_BATCH_BYTES)) {
      await writeBatch(rows)
      rows = []
      bytes = 0
    }
    rows.push(values)
    bytes += rowBytes
  }
  if (rows.length > 0) await writeBatch(rows)

  return { inserted, duplicates }
}

type AttributedValues = (string | number | null | undefined)[]
const ATTRIBUTED_COLUMNS = ['event_id', 'session_id', 'seq', 'ts', 'provider', 'model', 'cwd',
  'user_id', 'user_name', 'group_name', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
  'reasoning_tokens', 'turn', 'step', 'member_id', 'report_token_id', 'received_at_ms',
  // ★ v9：来源列在**最后**（列序与受控定义无关，这样加列不必重排既有绑定值）。
  'source']
// SQLite 每条最多 840 个参数（低于旧版 999），MySQL 最多 4,200（低于 65,535）。
// 512 KiB 是批量目标而不是新接收上限：原协议允许的单条大记录独立写入，绝不截断。
const ATTRIBUTED_BATCH_BYTES = 512 * 1024
const attributedSqlCache = new Map<number, string>()

function attributedInsertSql(rows: number): string {
  let sql = attributedSqlCache.get(rows)
  if (sql === undefined) {
    const rowValues = `(${ATTRIBUTED_COLUMNS.map(() => '?').join(',')})`
    const values = Array.from({ length: rows }, () => rowValues).join(',')
    sql = `INSERT INTO ${EVENT_TABLE} (${ATTRIBUTED_COLUMNS.join(',')}) VALUES ${values}`
    attributedSqlCache.set(rows, sql)
  }
  return sql
}

function isEventIdDuplicate(store: PortalStore, error: unknown): boolean {
  // 🚨 仅主键重投算幂等；其他唯一键、外键、CHECK 和字段截断都必须导致整批回滚。
  const message = error instanceof Error ? error.message : String(error)
  const detail = error as { errno?: number; code?: string } | null
  return store.kind === 'sqlite'
    ? /UNIQUE constraint failed: usage_event\.event_id(?:$|\s)/.test(message)
    : (detail?.errno === 1062 || detail?.code === 'ER_DUP_ENTRY' || /Duplicate entry/.test(message)) && /for key ['`](?:usage_event\.)?PRIMARY['`]\s*$/.test(message)
}
