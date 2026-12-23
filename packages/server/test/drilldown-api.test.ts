/**
 * 用量分布行下钻 —— server 路由层（`/api/v1/stats/drilldown` 与 `/breakdown` 增量）。
 *
 * 钉住：selector 与 window 契约、五个维度 × 全部允许 split 的精确与守恒、
 * 参数校验 400、数据范围（非管理员只看本人 / 点名别人 403 / 跨范围项目 200 空）、
 * cost:read 三态（缺席 / 未计价 / 多币种）、以及既有 `/breakdown`、`/records` 行为。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import {
  STATS_DRILL_SPLITS,
  type BreakdownResponse,
  type BreakdownRow,
  type StatsDrillDimension,
  type StatsDrilldownResponse,
} from '@ai-token-report/shared'
import { insertRecords, openPortalDb, openPortalStore } from '@ai-token-report/core/db'

import { IdentityRepository, MEMBER_ROLE_ID } from '../src/identity/index.js'
import { IngestRoute } from '../src/ingest-route.js'
import { StatsRoute } from '../src/stats-route.js'

let home: string
let dbPath: string
const T = Date.UTC(2026, 0, 15, 10, 0, 0)
const FROM = String(T)
const TO = String(T + 20_000)

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'atr-drill-api-'))
  dbPath = join(home, 'token-report', 'portal.sqlite')
})
afterEach(() => {
  try { rmSync(home, { recursive: true, force: true }) } catch { /* 清理失败不影响断言 */ }
})

type Body = Record<string, any>

async function world() {
  const repository = new IdentityRepository({ sqlitePath: dbPath })
  await repository.initialize({
    adminToken: 'tok-admin',
    adminName: '管理员',
    adminUsername: 'admin',
    adminPassword: 'test-password-2026',
  })
  const admin = (await repository.resolveBearer('tok-admin'))!
  const zhang = (await repository.createMember(admin, { name: '张三', role_ids: [MEMBER_ROLE_ID] })).member!
  const li = (await repository.createMember(admin, { name: '李四', role_ids: [MEMBER_ROLE_ID] })).member!
  const zhangKey = (await repository.issueAppKey(admin, { member_id: zhang.member_id })).token_secret
  const liKey = (await repository.issueAppKey(admin, { member_id: li.member_id })).token_secret
  const ingest = new IngestRoute({ identityStore: repository, dbPath })
  const route = new StatsRoute({ identityStore: repository, dbPath })

  const send = async (secret: string, records: Body[]): Promise<void> => {
    const res = await ingest.submit(
      {
        schemaVersion: 1,
        client: { userId: 'ignored', userName: 'ignored' },
        generatedAt: new Date().toISOString(),
        records,
      },
      `Bearer ${secret}`,
    )
    expect(res.status).toBe(200)
  }
  return { repository, admin, zhang, li, zhangKey, liKey, ingest, route, send }
}

function wire(id: string, over: Body = {}): Body {
  return {
    event_id: id,
    session_id: `session-${id}`,
    seq: 1,
    ts: T,
    source: 'dsh',
    provider: 'acme',
    model: 'm-a',
    input_tokens: 10,
    output_tokens: 2,
    cache_read_tokens: 30,
    cache_write_tokens: 1,
    reasoning_tokens: 0,
    cwd: 'D:\\a\\proj',
    turn: 1,
    step: 1,
    ...over,
  }
}

async function seed(w: Awaited<ReturnType<typeof world>>): Promise<void> {
  // 全局 provider / model 归一化规则：acme+alpha → Acme；模型规则含通配与限定。
  const store = await openPortalStore({ sqlitePath: dbPath })
  try {
    const rules: Array<[string, string | null, string]> = [
      ['acme', null, 'Acme'],
      ['alpha', null, 'Acme'],
      ['*', 'm-shared', '共享模型'],
      ['beta', 'm-only', 'Beta专属'],
    ]
    for (const [provider, model, alias] of rules) {
      await store.run(
        `INSERT INTO provider_alias (alias_id,scope,member_id,provider,model,alias,enabled,created_at_ms,updated_at_ms)
         VALUES ($id,'global',NULL,$provider,$model,$alias,1,1,1)`,
        { $id: randomUUID(), $provider: provider, $model: model, $alias: alias },
      )
    }
    // 两条单价：同属展示 provider `Acme` 的 CNY（acme/m-a）与 USD（alpha/m-shared）
    for (const [provider, model, currency, input, output, cr, cw] of [
      ['acme', 'm-a', 'CNY', 1000, 2000, 100, 0],
      ['alpha', 'm-shared', 'USD', 500, 1000, 50, 10],
    ] as const) {
      await store.run(
        `INSERT INTO model_price (
           price_id, provider, model, currency,
           input_micro_per_ktok, output_micro_per_ktok,
           cache_read_micro_per_ktok, cache_write_micro_per_ktok,
           effective_from_ms, effective_to_ms, created_at_ms, updated_at_ms
         ) VALUES ($id,$provider,$model,$currency,$input,$output,$cr,$cw,0,NULL,1,1)`,
        { $id: randomUUID(), $provider: provider, $model: model, $currency: currency, $input: input, $output: output, $cr: cr, $cw: cw },
      )
    }
  } finally { await store.close() }

  const tok = (i: number) => ({
    input_tokens: 10 + i, output_tokens: 2 + i, cache_read_tokens: 30 + i, cache_write_tokens: 1 + i,
  })
  await w.send(w.zhangKey, [
    wire('e1', { ts: T + 1000, provider: 'acme', model: 'm-a', cwd: 'D:\\a\\proj', ...tok(1) }),
    wire('e3', { ts: T + 3000, provider: 'beta', model: 'm-shared', source: 'trae', cwd: 'D:\\a\\proj-other', ...tok(3) }),
    wire('e5', { ts: T + 5000, provider: 'acme', model: 'm-a-pro', source: 'mystery', cwd: '', ...tok(5) }),
    wire('e6', { ts: T + 6000, provider: 'open/router', model: 'org/model/v1', cwd: 'D:\\x\\(unknown)', ...tok(6) }),
    wire('e8', { ts: T + 8000, provider: 'acme-labs', model: 'm-a', cwd: 'D:\\b\\skills-cli\\packages', ...tok(8) }),
  ])
  await w.send(w.liKey, [
    wire('e2', { ts: T + 2000, provider: 'alpha', model: 'm-shared', source: 'codex', cwd: 'D:\\b\\proj', ...tok(2) }),
    wire('e4', { ts: T + 4000, provider: 'beta', model: 'm-only', source: 'trae-cn', cwd: 'D:\\li-secret', ...tok(4) }),
    wire('e7', { ts: T + 7000, provider: 'open', model: 'router/org/model/v1', source: 'codex', cwd: 'D:\\a\\proj', ...tok(7) }),
  ])
  const raw = openPortalDb(dbPath)
  try {
    insertRecords(raw, [{
      source: 'dsh', eventId: 'u1', sessionId: 'session-u1', seq: 1, time: T + 9000,
      provider: 'acme', model: 'm-a', cwd: null, turn: null, step: null,
      usage: { input: 19, output: 11, cacheRead: 39, cacheWrite: 10, reasoning: 0, total: 79, calls: 1 },
    }])
  } finally { raw.close() }
}

async function setup() {
  const w = await world()
  await seed(w)
  return w
}

type QueryInput = Record<string, string> | URLSearchParams
function sp(input: QueryInput): URLSearchParams {
  return input instanceof URLSearchParams ? input : new URLSearchParams(input)
}

async function get(route: StatsRoute, sub: string, params: QueryInput, token: string | null = 'tok-admin') {
  const res = await route.handle(sub, sp(params), token === null ? null : `Bearer ${token}`)
  return { status: res.status, body: res.body as Body }
}

const base = (over: Record<string, string> = {}): Record<string, string> => ({
  identity_view: 'member', from: FROM, to: TO, ...over,
})

function sumRowNumeric(rows: BreakdownRow[]) {
  return rows.reduce((acc, row) => {
    acc.input += row.inputTokens
    acc.output += row.outputTokens
    acc.cacheRead += row.cacheReadTokens
    acc.cacheWrite += row.cacheWriteTokens
    acc.total += row.totalTokens
    acc.calls += row.calls
    return acc
  }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 })
}

function summaryNumeric(summary: StatsDrilldownResponse['summary']) {
  return {
    input: summary.inputTokens, output: summary.outputTokens,
    cacheRead: summary.cacheReadTokens, cacheWrite: summary.cacheWriteTokens,
    total: summary.totalTokens, calls: summary.calls,
  }
}

/** 选中的五个主表行：含 `/` 整键碰撞、跨厂商归一化模型、多原值折叠 provider、(unknown) 与来源原值。 */
const PICK: Record<StatsDrillDimension, string> = {
  'provider-model': 'open/router/org/model/v1',
  model: '共享模型',
  provider: 'Acme',
  source: 'trae',
  project: '(unknown)',
}

describe('下钻契约：selector / window 与五维 × 允许 split 的守恒', () => {
  test('/breakdown 总是带 window 与五行 selector；user / group / day / hour 不产生 selector', async () => {
    const w = await setup()
    const b = await get(w.route, 'breakdown', base({ by: 'provider-model' }))
    expect(b.status).toBe(200)
    const bd = b.body as BreakdownResponse & Body
    expect(bd.window).toEqual({
      from: T, to: T + 20_000,
      label: bd.window!.label,
    })
    expect(typeof bd.window!.label).toBe('string')
    expect(bd.window!.label.length).toBeGreaterThan(0)
    expect(bd.rows.length).toBeGreaterThan(0)
    for (const row of bd.rows) {
      expect(row.selector).toEqual({ dimension: 'provider-model', value: row.key })
    }
    expect(bd.rows.find((r) => r.key === PICK['provider-model'])?.calls).toBe(2)

    const users = await get(w.route, 'breakdown', base({ by: 'user' }))
    expect(users.status).toBe(200)
    expect((users.body as BreakdownResponse).window).toBeDefined()
    expect((users.body as BreakdownResponse).rows.every((r) => r.selector === undefined)).toBe(true)

    const days = await get(w.route, 'breakdown', base({ by: 'day' }))
    expect(days.status).toBe(200)
    expect((days.body as BreakdownResponse).rows.every((r) => r.selector === undefined)).toBe(true)

    // 旧 /records 也带上可选 project；cwd 原值保留
    const rec = await get(w.route, 'records', base({ limit: '50' }))
    expect(rec.status).toBe(200)
    expect(rec.body.rows.length).toBeGreaterThan(0)
    expect(rec.body.rows.every((r: Body) => typeof r.project === 'string')).toBe(true)
    expect(rec.body.rows.some((r: Body) => r.cwd === null && r.project === '(unknown)')).toBe(true)
  })

  test('五个维度各取一行：summary == 主表行，默认按人员；所有允许 split 四类 token + calls 闭合', async () => {
    const w = await setup()
    const dims: StatsDrillDimension[] = ['provider-model', 'model', 'provider', 'source', 'project']
    for (const dim of dims) {
      const list = await get(w.route, 'breakdown', base({ by: dim }))
      expect(list.status).toBe(200)
      const bd = list.body as BreakdownResponse
      const row = bd.rows.find((r) => r.selector?.value === PICK[dim])
      expect(row, `主表行 ${dim}=${PICK[dim]} 应存在`).toBeDefined()
      expect(row!.selector).toEqual({ dimension: dim, value: PICK[dim] })

      const defaultCall = await get(w.route, 'drilldown', base({
        drill_dimension: dim, drill_value: row!.selector!.value,
      }))
      expect(defaultCall.status).toBe(200)
      const body = defaultCall.body as StatsDrilldownResponse
      expect(body.selector).toEqual({ dimension: dim, value: PICK[dim] })
      expect(body.split_by).toBe('user') // 缺省默认按人员
      expect(body.window).toEqual(bd.window)
      expect(summaryNumeric(body.summary)).toEqual({
        input: row!.inputTokens, output: row!.outputTokens,
        cacheRead: row!.cacheReadTokens, cacheWrite: row!.cacheWriteTokens,
        total: row!.totalTokens, calls: row!.calls,
      })
      expect(body.summary.cacheHitRate).toBe(row!.cacheHitRate)
      expect(body.records).toBeUndefined()
      expect(Array.isArray(body.rows)).toBe(true)
      expect(body.rows!.every((r) => r.selector === undefined)).toBe(true) // by=user 无 selector
      expect(sumRowNumeric(body.rows!)).toEqual(summaryNumeric(body.summary))

      for (const split of STATS_DRILL_SPLITS[dim]) {
        const res = await get(w.route, 'drilldown', base({
          drill_dimension: dim, drill_value: row!.selector!.value, split_by: split,
          ...(split === 'records' ? { limit: '2', offset: '0' } : {}),
        }))
        expect(res.status, `${dim} / ${split}`).toBe(200)
        const drill = res.body as StatsDrilldownResponse
        expect(drill.split_by).toBe(split)
        expect(drill.window).toEqual(bd.window)
        expect(drill.selector).toEqual({ dimension: dim, value: PICK[dim] })
        expect(summaryNumeric(drill.summary)).toEqual(summaryNumeric(body.summary))

        if (split === 'records') {
          expect(drill.rows).toBeUndefined()
          expect(drill.records).toBeDefined()
          expect(drill.records!.limit).toBe(2)
          expect(drill.records!.offset).toBe(0)
          expect(drill.records!.total).toBe(body.summary.calls)
          expect(drill.records!.rows.length).toBeLessThanOrEqual(2)
          for (const rec of drill.records!.rows) {
            expect(typeof rec.project).toBe('string')
            expect(typeof rec.cwd === 'string' || rec.cwd === null).toBe(true)
          }
        } else {
          expect(drill.records).toBeUndefined()
          expect(Array.isArray(drill.rows)).toBe(true)
          const got = sumRowNumeric(drill.rows!)
          expect(got).toEqual({
            input: drill.summary.inputTokens, output: drill.summary.outputTokens,
            cacheRead: drill.summary.cacheReadTokens, cacheWrite: drill.summary.cacheWriteTokens,
            total: drill.summary.totalTokens, calls: drill.summary.calls,
          })
          if (split !== 'user') {
            // 等值维度子拆分行的 selector 与行 key 同源
            for (const r of drill.rows!) expect(r.selector).toEqual({ dimension: split, value: r.key })
          } else {
            for (const r of drill.rows!) expect(r.selector).toBeUndefined()
          }
        }
      }
    }
  })

  test('明细分页：total == summary.calls；翻页不重不漏，单页四项 token + calls 之和等于 summary', async () => {
    const w = await setup()
    const selector = { dimension: 'provider', value: 'Acme' }
    const first = await get(w.route, 'drilldown', base({
      drill_dimension: selector.dimension, drill_value: selector.value, split_by: 'records', limit: '2', offset: '0',
    }))
    expect(first.status).toBe(200)
    const body = first.body as StatsDrilldownResponse
    expect(body.records!.total).toBe(body.summary.calls)
    expect(body.records!.total).toBeGreaterThan(2)
    const ids: string[] = []
    let offset = 0
    let calls = 0
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    while (offset < body.records!.total) {
      const page = await get(w.route, 'drilldown', base({
        drill_dimension: selector.dimension, drill_value: selector.value, split_by: 'records',
        limit: '2', offset: String(offset),
      }))
      expect(page.status).toBe(200)
      const pb = page.body as StatsDrilldownResponse
      expect(pb.records!.offset).toBe(offset)
      expect(pb.records!.limit).toBe(2)
      expect(pb.records!.total).toBe(body.records!.total)
      for (const row of pb.records!.rows) {
        ids.push(row.eventId)
        calls += 1
        tokens.input += row.inputTokens; tokens.output += row.outputTokens
        tokens.cacheRead += row.cacheReadTokens; tokens.cacheWrite += row.cacheWriteTokens
        tokens.total += row.totalTokens
      }
      offset += 2
    }
    expect(new Set(ids).size).toBe(ids.length)
    expect(calls).toBe(body.summary.calls)
    expect({ input: body.summary.inputTokens, output: body.summary.outputTokens, cacheRead: body.summary.cacheReadTokens, cacheWrite: body.summary.cacheWriteTokens, total: body.summary.totalTokens }).toEqual(tokens)
  })
})

describe('精确筛选与既有条件继承 / 时间窗', () => {
  test('顶部 provider 仍是子串 OR；精确下钻 AND 后只取被点击那一行', async () => {
    const w = await setup()
    const b = await get(w.route, 'breakdown', base({ by: 'provider', provider: 'acme' }))
    expect(b.status).toBe(200)
    const rows = (b.body as BreakdownResponse).rows
    expect(rows.map((r) => r.key).sort()).toEqual(['Acme', 'acme-labs'])
    const acme = rows.find((r) => r.key === 'Acme')!
    expect(acme.calls).toBe(4) // e1,e2,e5,u1；不含 acme-labs

    const d = await get(w.route, 'drilldown', base({
      provider: 'acme', drill_dimension: 'provider', drill_value: 'Acme',
    }))
    expect(d.status).toBe(200)
    const body = d.body as StatsDrilldownResponse
    expect(body.summary.calls).toBe(acme.calls)
    expect(body.summary.totalTokens).toBe(acme.totalTokens)
    expect(body.rows!.find((r) => r.key === 'acme-labs')).toBeUndefined()

    // 斜杠 / 碰撞整键必须按服务器 selector 原样回传（URL 编码由 URLSearchParams 处理）
    const pm = await get(w.route, 'drilldown', base({
      drill_dimension: 'provider-model', drill_value: PICK['provider-model'],
    }))
    expect(pm.status).toBe(200)
    expect((pm.body as StatsDrilldownResponse).summary.calls).toBe(2)
  })

  test('drilldown 拒收 period，只认显式绝对窗口；回显的 from/to 与请求一致（label 按绝对边界生成，不作为周期文案）', async () => {
    const w = await setup()
    const ok = await get(w.route, 'drilldown', base({ drill_dimension: 'provider', drill_value: 'Acme' }))
    expect(ok.status).toBe(200)
    expect((ok.body as StatsDrilldownResponse).window.from).toBe(T)
    expect((ok.body as StatsDrilldownResponse).window.to).toBe(T + 20_000)
    expect(typeof (ok.body as StatsDrilldownResponse).window.label).toBe('string')
    expect((ok.body as StatsDrilldownResponse).window.label.length).toBeGreaterThan(0)

    const withPeriod = await get(w.route, 'drilldown', {
      period: 'last7d', identity_view: 'member', drill_dimension: 'provider', drill_value: 'Acme',
    })
    expect(withPeriod.status).toBe(400)
    expect(String(withPeriod.body.reason)).toContain('period')

    // 绝对窗口之外的同一行 → 空结果（证明 from/to 真生效、不是重新解释 period）
    const outside = await get(w.route, 'drilldown', {
      identity_view: 'member', from: String(T + 100_000), to: String(T + 200_000),
      drill_dimension: 'provider', drill_value: 'Acme',
    })
    expect(outside.status).toBe(200)
    const outBody = outside.body as StatsDrilldownResponse
    expect(outBody.summary.calls).toBe(0)
    expect(outBody.rows).toEqual([])
    expect(outBody.summary.totalTokens).toBe(0)

    // 无 from/to 的 drilldown 是合法的「该侧无界」，回显 null
    const unbounded = await get(w.route, 'drilldown', { identity_view: 'member', drill_dimension: 'provider', drill_value: 'Acme' })
    expect(unbounded.status).toBe(200)
    expect((unbounded.body as StatsDrilldownResponse).window.from).toBeNull()
    expect((unbounded.body as StatsDrilldownResponse).window.to).toBeNull()
  })
})

describe('参数校验（一律 400，不静默兜底）', () => {
  test('drill_dimension / drill_value / split_by / limit / offset / period 的非法组合', async () => {
    const w = await setup()
    const valid: Record<string, string> = base({ drill_dimension: 'provider', drill_value: 'Acme' })
    const status = async (params: QueryInput) => (await get(w.route, 'drilldown', params)).status

    const noDim = new URLSearchParams(valid); noDim.delete('drill_dimension'); expect(await status(noDim)).toBe(400)
    const badDim = new URLSearchParams(valid); badDim.set('drill_dimension', 'user'); expect(await status(badDim)).toBe(400)
    const noValue = new URLSearchParams(valid); noValue.delete('drill_value'); expect(await status(noValue)).toBe(400)
    const emptyValue = new URLSearchParams(valid); emptyValue.set('drill_value', ''); expect(await status(emptyValue)).toBe(400)
    const duplicate = new URLSearchParams(valid); duplicate.append('drill_value', 'Acme'); expect(await status(duplicate)).toBe(400)
    const dupDim = new URLSearchParams(valid); dupDim.append('drill_dimension', 'provider'); expect(await status(dupDim)).toBe(400)
    expect(await status({ ...valid, split_by: 'provider' })).toBe(400)
    expect(await status({ ...valid, split_by: 'bogus' })).toBe(400)
    expect(await status({ ...valid, split_by: 'records', limit: '0' })).toBe(400)
    expect(await status({ ...valid, split_by: 'records', limit: '2001' })).toBe(400)
    expect(await status({ ...valid, split_by: 'records', limit: 'abc' })).toBe(400)
    expect(await status({ ...valid, split_by: 'records', offset: '-1' })).toBe(400)
    expect(await status({ ...valid, split_by: 'records', offset: 'abc' })).toBe(400)
    expect(await status({ ...valid, limit: '10' })).toBe(400) // 非 records 带分页
    expect(await status({ ...valid, offset: '0' })).toBe(400)
    expect(await status({ ...valid, period: 'last7d' })).toBe(400)
    expect(await status({ ...valid, from: 'abc' })).toBe(400)
    expect(await status({ ...valid, from: '30', to: '20' })).toBe(400)

    // 值不存在不是参数错误：200 + 零结果
    const missing = await get(w.route, 'drilldown', base({ drill_dimension: 'source', drill_value: 'nope' }))
    expect(missing.status).toBe(200)
    expect((missing.body as StatsDrilldownResponse).summary.calls).toBe(0)
    expect((missing.body as StatsDrilldownResponse).rows).toEqual([])

    // 值原样比较、不 trim：前后空格的同名值不命中（不是 400）
    const spaced = await get(w.route, 'drilldown', base({ drill_dimension: 'provider', drill_value: ' Acme ' }))
    expect(spaced.status).toBe(200)
    expect((spaced.body as StatsDrilldownResponse).summary.calls).toBe(0)
  })
})

describe('权限与数据范围：stats:read 门禁 + applyDataScope 全沿用', () => {
  test('无 token 401；无 stats:read 凭证 403；member 只看自己、点名别人 403、跨范围项目 200 空', async () => {
    const w = await setup()
    const params = base({ drill_dimension: 'provider-model', drill_value: 'Acme/m-a' })
    expect((await get(w.route, 'drilldown', params, null)).status).toBe(401)

    const narrow = (await w.repository.issueToken(w.admin, {
      member_id: w.zhang.member_id, label: '无 stats:read', scopes: ['identity:read', 'usage:write'],
    })).token_secret
    expect((await get(w.route, 'drilldown', params, narrow)).status).toBe(403)

    // admin 看全部门：Acme/m-a = e1(zhang) + u1(未归属) = 2
    expect((await get(w.route, 'drilldown', params)).body.summary.calls).toBe(2)
    // 张三的 appKey：自动收窄到自己；同 selector 只剩 e1
    const mine = await get(w.route, 'drilldown', params, w.zhangKey)
    expect(mine.status).toBe(200)
    expect((mine.body as StatsDrilldownResponse).summary.calls).toBe(1)
    expect((mine.body as StatsDrilldownResponse).summary.totalTokens).toBe(11 + 3 + 31 + 2)
    expect((mine.body as StatsDrilldownResponse).records).toBeUndefined()

    // 显式点名别人：仍 403（不静默换成自己）
    const denied = await get(w.route, 'drilldown', { ...params, member_id: w.li.member_id }, w.zhangKey)
    expect(denied.status).toBe(403)
    expect(String(denied.body.reason)).toContain('只能查看本人')

    // 别人的项目名：范围内没有 → 200 空，不泄露存在性
    const secret = await get(w.route, 'drilldown', base({
      drill_dimension: 'project', drill_value: 'li-secret',
    }), w.zhangKey)
    expect(secret.status).toBe(200)
    expect((secret.body as StatsDrilldownResponse).summary.calls).toBe(0)
    expect((secret.body as StatsDrilldownResponse).rows).toEqual([])
    // 同一个项目管理员能看见（证明不是名字写错）
    const visible = await get(w.route, 'drilldown', base({ drill_dimension: 'project', drill_value: 'li-secret' }))
    expect(visible.status).toBe(200)
    expect((visible.body as StatsDrilldownResponse).summary.calls).toBe(1)
  })
})

describe('费用：cost:read 缺席不算不下发；有权限时未计价 / 多币种沿用', () => {
  test('有权限：summary.cost 出现；同展示 provider 下 CNY + USD 各自累加、未计价显式给出', async () => {
    const w = await setup()
    const res = await get(w.route, 'drilldown', base({
      drill_dimension: 'provider', drill_value: 'Acme',
    }))
    expect(res.status).toBe(200)
    const body = res.body as StatsDrilldownResponse
    const cost = body.summary.cost!
    expect(cost).toBeDefined()
    expect(cost.costs.map((c) => c.currency).sort()).toEqual(['CNY', 'USD'])
    expect(cost.costs.find((c) => c.currency === 'CNY')!.amountMicro).toBeGreaterThan(0)
    expect(cost.costs.find((c) => c.currency === 'USD')!.amountMicro).toBeGreaterThan(0)
    // 未计价 token 显式给出：Acme 里的 e5/u1 没有单价，未计价比例不能当 0
    expect(cost.unpricedTokens).toBeGreaterThan(0)
    expect(cost.unpricedRate).toBeGreaterThan(0)
    expect(cost.unpricedRate).toBeLessThanOrEqual(1)
    expect(cost.pricedTokens + cost.unpricedTokens).toBe(body.summary.totalTokens)
    expect(cost.pricing.pricingSource).toBe('db')

    // 明细逐条：CNY / USD / 未计价 currency:null 三种都在；未计价不是 0 元
    const rec = await get(w.route, 'drilldown', base({
      drill_dimension: 'provider', drill_value: 'Acme', split_by: 'records', limit: '100',
    }))
    expect(rec.status).toBe(200)
    const recBody = rec.body as StatsDrilldownResponse
    const rows = recBody.records!.rows
    expect(rows.some((r) => r.cost?.currency === 'CNY')).toBe(true)
    expect(rows.some((r) => r.cost?.currency === 'USD')).toBe(true)
    expect(rows.some((r) => r.cost?.currency === null)).toBe(true)
    // 行拆分（user）的费用也闭合：按币种各自相加 == summary 各币种
    const split = await get(w.route, 'drilldown', base({
      drill_dimension: 'provider', drill_value: 'Acme', split_by: 'user',
    }))
    const splitBody = split.body as StatsDrilldownResponse
    for (const cur of cost.costs) {
      const sum = splitBody.rows!
        .flatMap((r) => r.cost?.costs ?? [])
        .filter((c) => c.currency === cur.currency)
        .reduce((n, c) => n + c.amountMicro, 0)
      expect(sum).toBe(cur.amountMicro)
    }
  })

  test('无 cost:read：不出现 cost 字段（不是 0 / 空对象 / 未计价占位），用量仍可下钻', async () => {
    const w = await setup()
    const noCost = (await w.repository.issueToken(w.admin, {
      member_id: w.zhang.member_id, label: '无费用', scopes: ['stats:read'],
    })).token_secret
    const res = await get(w.route, 'drilldown', base({
      drill_dimension: 'provider', drill_value: 'Acme',
    }), noCost)
    expect(res.status).toBe(200)
    const body = res.body as StatsDrilldownResponse
    expect('cost' in body.summary).toBe(false)
    expect(body.summary.calls).toBeGreaterThan(0)
    expect(body.rows!.every((r) => !('cost' in r))).toBe(true)

    const rec = await get(w.route, 'drilldown', base({
      drill_dimension: 'provider', drill_value: 'Acme', split_by: 'records', limit: '100',
    }), noCost)
    expect(rec.status).toBe(200)
    const recBody = rec.body as StatsDrilldownResponse
    expect(recBody.records!.rows.every((r) => !('cost' in r))).toBe(true)
    expect(recBody.records!.rows.every((r) => typeof r.project === 'string')).toBe(true)

    // 既有 /records 同样不发 cost，但带上 project
    const old = await get(w.route, 'records', base({ limit: '5' }), noCost)
    expect(old.status).toBe(200)
    expect(old.body.rows.every((r: Body) => !('cost' in r))).toBe(true)
    expect(old.body.rows.every((r: Body) => typeof r.project === 'string')).toBe(true)
  })
})
