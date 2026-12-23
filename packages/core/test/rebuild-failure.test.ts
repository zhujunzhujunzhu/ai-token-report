/**
 * 本地库**重建失败**的降级与报错。
 *
 * 背景：单个日志文件有坏帧时，重建（全量严格扫描）必须失败 —— 这是正确行为
 * （宁可保留旧缓存，也不写半份数据）。但失败之后还有三件事必须正确：
 *
 * 1. 报错要说明**是哪个文件**读不完整（否则只能逐文件全量解码去猜）；
 * 2. 本次取数必须继续读旧库，而不是降级直扫（本机实测：重建 73 秒失败 +
 *    随后 831 MB 全量直扫，面板卡两分钟，而数还是旧数）；
 * 3. 不能每次轮询都重跑一遍全量重建（坏日志不会在一次轮询间隔内自己变好）。
 *
 * 对应实现：`scanner.ts` 的 `incompleteFiles`、`db/ingest.ts` 的错误码、
 * `db/stats.ts` 的「刷新失败仍读库」与重建冷却。
 *
 *   bun test packages/core
 */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import {
  ingest,
  isRebuildIncompleteError,
  openDatabaseForIngest,
  openStats,
  queryRecords,
} from '../src/db/index.js'
import type { Database } from '../src/db/driver.js'

let home: string
let sessionsRoot: string
let dbPath: string
let db: Database

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'atr-rebuild-failure-'))
  sessionsRoot = join(home, 'sessions')
  mkdirSync(sessionsRoot)
  dbPath = join(home, 'usage.sqlite')
  db = openDatabaseForIngest(dbPath)
})

afterEach(() => {
  db.close()
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    /* Windows 下 WAL 句柄可能晚一拍释放；清理失败不影响测试结论 */
  }
})

const event = (seq: number, input = 10) => ({
  type: 'assistant/message',
  seq,
  time: 1_790_000_000_000 + seq,
  data: {
    usage: { inputTokens: input, outputTokens: 2, cacheReadTokens: 100, cacheWriteTokens: 3 },
    message: { source: { provider: 'test', model: 'm' } },
  },
})
const sessionLine = () => ({ type: 'session', cwd: '/project' })
const frame = (events: unknown[]) =>
  zstdCompressSync(Buffer.from(events.map((value) => JSON.stringify(value)).join('\n') + '\n'))

/** 写一个标准格式的会话日志，返回路径。 */
function file(name: string, events: unknown[], session = 's1'): string {
  const path = join(sessionsRoot, 'project', session, name)
  mkdirSync(join(sessionsRoot, 'project', session), { recursive: true })
  writeFileSync(path, frame([sessionLine(), ...events]))
  return path
}

/** 把日志截成「帧头都不完整」的 8 字节 —— 重建时必然读不完整，且永远修不好。 */
function corrupt(path: string): void {
  writeFileSync(path, frame([event(1)]).subarray(0, 8))
}

/** 触发一次重建：删掉扫描版本表让 `revisionChanged` 成立（库里有事件 ⇒ reset）。 */
function forceRebuild(): void {
  db.exec('DROP TABLE local_scan_meta')
}

async function catchError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run()
    return undefined
  } catch (err) {
    return err
  }
}

test('重建失败时报错带出读不完整的文件路径与原因，且旧缓存原样保留', async () => {
  const log = file('session.v3.jsonl.zstd', [event(1)])
  await ingest({ sessionsRoot, dbPath, db })

  corrupt(log)
  forceRebuild()

  const error = await catchError(() => ingest({ sessionsRoot, dbPath, db }))
  expect(error).toBeInstanceOf(Error)
  // ★ 错误码让调用方能把「日志侧重建失败」与「库被占用 / 写失败」区分开
  expect(isRebuildIncompleteError(error)).toBe(true)
  const message = (error as Error).message
  expect(message).toContain('重建已延后')
  // ★ 定位信息：路径 + 原因，缺一不可（只有一句话时只能逐文件解码去猜）
  expect(message).toContain('session.v3.jsonl.zstd')
  expect(message).toContain('坏帧')
  // 旧缓存必须原样保留：失败路径不写半份数据
  expect(queryRecords(db).map((row) => row.seq)).toEqual([1])
})

test('重建失败时仍读旧库并如实提示，绝不降级直扫', async () => {
  const log = file('session.v3.jsonl.zstd', [event(1)])
  const warm = await openStats({ sessionsRoot, dbPath })
  try {
    expect(warm.source).toBe('sql')
    expect(warm.totals().calls).toBe(1)
  } finally {
    warm.close()
  }

  corrupt(log)
  forceRebuild()

  const s = await openStats({ sessionsRoot, dbPath })
  try {
    // 🚨 绝不能是 scan：那意味着这一页要等一次全量直扫（本机真实数据 831 MB）
    expect(s.source).toBe('sql')
    expect(s.degradedReason).toBeTruthy()
    expect(String(s.degradedReason)).toContain('上一次入库')
    // 原因要能定位到文件：面板红字本身就是排查入口
    expect(String(s.degradedReason)).toContain('session.v3.jsonl.zstd')
    expect(s.totals().calls).toBe(1)
  } finally {
    s.close()
  }
})

test('重建失败后短时间内不重复全量重建（冷却），但仍如实提示', async () => {
  const log = file('session.v3.jsonl.zstd', [event(1)])
  const warm = await openStats({ sessionsRoot, dbPath })
  warm.close()

  corrupt(log)
  forceRebuild()

  const first = await openStats({ sessionsRoot, dbPath })
  try {
    expect(first.source).toBe('sql')
    expect(String(first.degradedReason)).toContain('上一次入库')
  } finally {
    first.close()
  }

  // 把日志修好：如果这一轮又跑了重建，它会成功并清掉 degradedReason。
  writeFileSync(log, frame([sessionLine(), event(1), event(2)]))

  const second = await openStats({ sessionsRoot, dbPath })
  try {
    // 冷却期内不重试 ⇒ 本次仍是上一次入库的结果（第 2 条还没进来）
    expect(second.source).toBe('sql')
    expect(String(second.degradedReason)).toContain('上一次入库')
    expect(second.totals().calls).toBe(1)
  } finally {
    second.close()
  }
})
