/**
 * 用量分布行下钻 —— 上报库查询层的精确条件 / 项目白名单 / 守恒 / 费用 / cube 对照。
 *
 * ★ 这里钉住的核心不变量：
 *   1. selector 必须选中**与主表分组同一事件集合**（归一化表达式 / provider-model
 *      拼接键 / source 原值 / project 的同一 `projectOf(cwd)`）；
 *   2. 五个维度 × 每个允许 split 的整数量加总 == 被点击行 / summary；
 *   3. 项目 `(unknown)` 必须包含 NULL、空串与真实归到该名字的 cwd；空集合恒假；
 *   4. 无 cost:read（withCost=false）时金额字段整块缺席；有权限时未计价 / 多币种
 *      按既有费用口径，不跨币种相加。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { STATS_DRILL_SPLITS, type BreakdownRow, type StatsDrillSelector } from '@ai-token-report/shared'

import {
  ANY_PROVIDER,
  DrillScopeTooLargeError,
  MAX_EXACT_CWDS,
  aliasRulesOf,
  applyDrillSelector,
  backfillCube,
  buildWhere,
  insertAttributedRecords,
  insertRecords,
  openPortalDb,
  openPortalStats,
  openPortalStore,
  PortalStatsSession,
  type AliasRules,
  type IngestRecord,
  type ProjectAliasMap,
  type QueryFilter,
  type QueryGroupRow,
} from '../src/db/index.js'
import type { TokenCounts, UsageRecord } from '../src/types.js'
import type { StatsDrillDimension } from '@ai-token-report/shared'

let home: string
let dbPath: string
const TARGET = () => ({ sqlitePath: dbPath })
const T = Date.UTC(2026, 0, 15, 10, 0, 0)

const MAIN_ALIASES: AliasRules = aliasRulesOf([
  { scope: 'global', memberId: null, provider: 'acme', model: null, alias: 'Acme' },
  { scope: 'global', memberId: null, provider: 'alpha', model: null, alias: 'Acme' },
  { scope: 'global', memberId: null, provider: ANY_PROVIDER, model: 'm-shared', alias: '共享模型' },
  { scope: 'global', memberId: null, provider: 'beta', model: 'm-only', alias: 'Beta专属' },
])

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'atr-drill-'))
  dbPath = join(home, 'token-report', 'portal.sqlite')
})
afterEach(() => {
  try { rmSync(home, { recursive: true, force: true }) } catch { /* 清理失败不影响断言 */ }
})

function wire(id: string, over: Partial<IngestRecord> = {}): IngestRecord {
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

function usage(id: string, cwd: string | null, over: Partial<UsageRecord> = {}): UsageRecord {
  return {
    source: 'dsh',
    eventId: id,
    sessionId: `session-${id}`,
    seq: 1,
    time: T + 10_000,
    provider: 'acme',
    model: 'm-a',
    cwd,
    turn: null,
    step: null,
    usage: { input: 19, output: 11, cacheRead: 39, cacheWrite: 10, reasoning: 0, total: 79, calls: 1 },
    ...over,
  }
}

async function addMember(store: Awaited<ReturnType<typeof openPortalStore>>, name: string): Promise<string> {
  const id = randomUUID()
  await store.run(
    "INSERT INTO members (member_id,display_name,status,created_at_ms,updated_at_ms) VALUES ($id,$name,'active',1,1)",
    { $id: id, $name: name },
  )
  return id
}

/**
 * 主夹具：覆盖多原值折叠成同一展示 provider（acme+alpha→Acme）、provider 前缀
 * 邻居（acme-labs）、通配/限定模型规则、含 `/` 的拼接键碰撞、未归属 / 待确认历史、
 * NULL / 空串 / 真实 `(unknown)` cwd、未知 source。
 */
async function seedMain(): Promise<void> {
  const store = await openPortalStore(TARGET())
  try {
    const zhang = await addMember(store, '张三')
    const li = await addMember(store, '李四')
    const tokens = (i: number) => ({
      input_tokens: 10 + i, output_tokens: 2 + i, cache_read_tokens: 30 + i, cache_write_tokens: 1 + i,
    })
    await insertAttributedRecords(store, [
      wire('e1', { ts: T + 1000, provider: 'acme', model: 'm-a', source: 'dsh', cwd: 'D:\\a\\proj', ...tokens(1) }),
      wire('e3', { ts: T + 3000, provider: 'beta', model: 'm-shared', source: 'trae', cwd: 'D:\\a\\proj-other', ...tokens(3) }),
      wire('e5', { ts: T + 5000, provider: 'acme', model: 'm-a-pro', source: 'mystery', cwd: '', ...tokens(5) }),
      wire('e6', { ts: T + 6000, provider: 'open/router', model: 'org/model/v1', source: 'dsh', cwd: 'D:\\x\\(unknown)', ...tokens(6) }),
      wire('e8', { ts: T + 8000, provider: 'acme-labs', model: 'm-a', source: 'dsh', cwd: 'D:\\b\\skills-cli\\packages', ...tokens(8) }),
    ], { userId: '张三', userName: '张三', memberId: zhang })
    await insertAttributedRecords(store, [
      wire('e2', { ts: T + 2000, provider: 'alpha', model: 'm-shared', source: 'codex', cwd: 'D:\\b\\proj', ...tokens(2) }),
      wire('e4', { ts: T + 4000, provider: 'beta', model: 'm-only', source: 'trae-cn', cwd: null, ...tokens(4) }),
      wire('e7', { ts: T + 7000, provider: 'open', model: 'router/org/model/v1', source: 'codex', cwd: 'D:\\a\\proj', ...tokens(7) }),
    ], { userId: '李四', userName: '李四', memberId: li })
    // 待确认历史身份：无 member_id 但有 user_id（成员视图的 legacy:… 行）
    await insertAttributedRecords(store, [
      wire('e9', { ts: T + 9000, provider: 'acme', model: 'm-a', source: 'dsh', cwd: 'D:\\a\\proj-other', ...tokens(9) }),
    ], { userId: '历史用户', userName: '历史用户' })
  } finally {
    await store.close()
  }
  // 未归属的两条：走本地同步入口（user_id/member_id 均为 NULL）
  const raw = openPortalDb(dbPath)
  try {
    insertRecords(raw, [
      usage('u1', null, { time: T + 10_000 }),
      usage('u2', 'D:\\a\\proj', { time: T + 11_000, provider: 'beta', model: 'm-only' }),
    ])
  } finally {
    raw.close()
  }
}

/** 插几条单价：覆盖 CNY / USD、含 `/` 的原始值、以及部分未配价。 */
async function seedPrices(): Promise<void> {
  const store = await openPortalStore(TARGET())
  try {
    const prices: Array<[string, string, string, number, number, number, number]> = [
      ['acme', 'm-a', 'CNY', 1000, 2000, 100, 0],
      ['alpha', 'm-shared', 'USD', 500, 1000, 50, 10],
      ['beta', 'm-shared', 'CNY', 300, 400, 30, 0],
      ['open', 'router/org/model/v1', 'CNY', 700, 0, 0, 0],
    ]
    for (const [provider, model, currency, input, output, cacheRead, cacheWrite] of prices) {
      await store.run(
        `INSERT INTO model_price (
           price_id, provider, model, currency,
           input_micro_per_ktok, output_micro_per_ktok,
           cache_read_micro_per_ktok, cache_write_micro_per_ktok,
           effective_from_ms, effective_to_ms, created_at_ms, updated_at_ms
         ) VALUES ($id,$provider,$model,$currency,$input,$output,$cr,$cw,0,NULL,1,1)`,
        {
          $id: randomUUID(), $provider: provider, $model: model, $currency: currency,
          $input: input, $output: output, $cr: cacheRead, $cw: cacheWrite,
        },
      )
    }
  } finally {
    await store.close()
  }
}

async function openDrill(
  selector?: StatsDrillSelector,
  filter: QueryFilter = {},
  opts: { withCost?: boolean; aliases?: AliasRules; projectAliases?: ProjectAliasMap } = {},
): Promise<PortalStatsSession> {
  return await openPortalStats(
    TARGET(),
    { identityView: 'member', ...filter },
    async () => opts.aliases ?? MAIN_ALIASES,
    opts.withCost === true,
    async () => opts.projectAliases ?? new Map(),
    selector,
  )
}

function sumCounts(rows: readonly QueryGroupRow[]): TokenCounts {
  const total: TokenCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, calls: 0 }
  for (const row of rows) {
    total.input += row.counts.input
    total.output += row.counts.output
    total.cacheRead += row.counts.cacheRead
    total.cacheWrite += row.counts.cacheWrite
    total.reasoning += row.counts.reasoning
    total.calls += row.counts.calls
    total.total += row.counts.total
  }
  return total
}

function expectCountsEqual(left: TokenCounts, right: TokenCounts): void {
  expect({
    input: left.input, output: left.output, cacheRead: left.cacheRead,
    cacheWrite: left.cacheWrite, reasoning: left.reasoning, total: left.total, calls: left.calls,
  }).toEqual({
    input: right.input, output: right.output, cacheRead: right.cacheRead,
    cacheWrite: right.cacheWrite, reasoning: right.reasoning, total: right.total, calls: right.calls,
  })
}

/** 行费用按币种求和（不换算、不跨币种）；同时给出可加的 token 口径。 */
function sumRowCost(rows: readonly BreakdownRow[]): {
  amounts: Map<string, number>
  tokens: Map<string, number>
  pricedTokens: number
  unpricedTokens: number
} {
  const amounts = new Map<string, number>()
  const tokens = new Map<string, number>()
  let pricedTokens = 0
  let unpricedTokens = 0
  for (const row of rows) {
    if (!row.cost) continue
    for (const item of row.cost.costs) {
      amounts.set(item.currency, (amounts.get(item.currency) ?? 0) + item.amountMicro)
      tokens.set(item.currency, (tokens.get(item.currency) ?? 0) + item.tokens)
    }
    pricedTokens += row.cost.pricedTokens
    unpricedTokens += row.cost.unpricedTokens
  }
  return { amounts, tokens, pricedTokens, unpricedTokens }
}

function rowCostMap(summaryCost: NonNullable<Awaited<ReturnType<PortalStatsSession['costTotals']>>>) {
  return {
    amounts: new Map(summaryCost.costs.map((item) => [item.currency, item.amountMicro])),
    tokens: new Map(summaryCost.costs.map((item) => [item.currency, item.tokens])),
    pricedTokens: summaryCost.pricedTokens,
    unpricedTokens: summaryCost.unpricedTokens,
  }
}

describe('核心筛选：精确 provider / model / provider-model / source', () => {
  test('归一化后的展示名精确匹配主表行，不混入同前缀邻居与原值', async () => {
    await seedMain()
    const s = await openDrill()
    try {
      const byProvider = await s.groups('provider')
      const acme = byProvider.find((r) => r.key === 'Acme')!
      expect(acme).toBeDefined()
      expect(acme.counts.calls).toBe(5) // e1,e2,e5,e9,u1；不含 acme-labs 的 e8

      const d = await openDrill({ dimension: 'provider', value: 'Acme' }, { identityView: 'member' })
      try {
        expectCountsEqual(await d.totals(), acme.counts)
        const page = await d.records(100, 0)
        expect(page.total).toBe(acme.counts.calls)
        expect(page.rows.map((r) => r.eventId).sort()).toEqual(['e1', 'e2', 'e5', 'e9', 'u1'])
        expect(page.rows.some((r) => r.eventId === 'e8')).toBe(false)
      } finally { await d.close() }

      // 大小写敏感：展示名是 Acme，而不是原始 acme
      const lower = await openDrill({ dimension: 'provider', value: 'acme' }, { identityView: 'member' })
      try {
        expect((await lower.totals()).calls).toBe(0)
        expect((await lower.records(100, 0)).total).toBe(0)
      } finally { await lower.close() }

      // 模型：共享模型跨 alpha/beta，两个原始模型名都被折叠进来；不含限定规则外的 m-only
      const byModel = await s.groups('model')
      const shared = byModel.find((r) => r.key === '共享模型')!
      expect(shared.counts.calls).toBe(2)
      const dm = await openDrill({ dimension: 'model', value: '共享模型' }, { identityView: 'member' })
      try {
        expectCountsEqual(await dm.totals(), shared.counts)
        expect((await dm.records(100, 0)).rows.map((r) => r.eventId).sort()).toEqual(['e2', 'e3'])
      } finally { await dm.close() }

      // 模型精确不按子串：m-a 不含 m-a-pro
      const dma = await openDrill({ dimension: 'model', value: 'm-a' }, { identityView: 'member' })
      try {
        expect((await dma.totals()).calls).toBe(4) // e1,e8,e9,u1
        expect((await dma.records(100, 0)).rows.some((r) => r.eventId === 'e5')).toBe(false)
      } finally { await dma.close() }
    } finally { await s.close() }
  })

  test('来源精确（trae ≠ trae-cn，未知来源按原值）与整键 provider-model（含 `/` 碰撞）', async () => {
    await seedMain()
    const s = await openDrill()
    try {
      for (const [source, ids] of [['trae', ['e3']], ['trae-cn', ['e4']], ['mystery', ['e5']]] as const) {
        const d = await openDrill({ dimension: 'source', value: source }, { identityView: 'member' })
        try {
          const page = await d.records(100, 0)
          expect(page.total).toBe(ids.length)
          expect(page.rows.map((r) => r.eventId).sort()).toEqual([...ids])
        } finally { await d.close() }
      }

      const combo = (await s.groups('provider-model')).find((r) => r.key === 'open/router/org/model/v1')!
      // 两个不同 raw pair 拼成同一个 key（e6 与 e7）—— 当前口径合并成一行，下钻按整键必须覆盖两者
      expect(combo.counts.calls).toBe(2)
      const d = await openDrill({ dimension: 'provider-model', value: combo.key }, { identityView: 'member' })
      try {
        expectCountsEqual(await d.totals(), combo.counts)
        const page = await d.records(100, 0)
        expect(page.total).toBe(2)
        expect(page.rows.map((r) => r.eventId).sort()).toEqual(['e6', 'e7'])
      } finally { await d.close() }
    } finally { await s.close() }
  })

  test('与既有筛选 AND：provider 子串仍可多选 OR，但精确 selector 不会放宽', async () => {
    await seedMain()
    // 子串 acme 同时命中 Acme 与 acme-labs；精确到 Acme 后 acme-labs 必须消失
    const base: QueryFilter = { identityView: 'member', providers: ['acme'] }
    const s = await openDrill(undefined, base)
    try {
      expect((await s.groups('provider')).map((r) => r.key).sort()).toEqual(['Acme', 'acme-labs'])
    } finally { await s.close() }
    const d = await openDrill({ dimension: 'provider', value: 'Acme' }, base)
    try {
      expect((await d.totals()).calls).toBe(5)
      expect((await d.records(100, 0)).rows.some((r) => r.eventId === 'e8')).toBe(false)
    } finally { await d.close() }
  })
})

describe('项目精确条件：同一 projectOf(cwd) 的 cwd 白名单', () => {
  test('默认 projectName：proj 不吞 proj-other；(unknown) 覆盖 null / 空串 / 同名目录；空集合恒假', async () => {
    await seedMain()
    const s = await openDrill()
    try {
      const projects = await s.groups('project')
      expect(projects.map((r) => r.key).sort()).toEqual(['(unknown)', 'packages', 'proj', 'proj-other'])
      const proj = projects.find((r) => r.key === 'proj')!
      const unknown = projects.find((r) => r.key === '(unknown)')!

      const d = await openDrill({ dimension: 'project', value: 'proj' }, { identityView: 'member' })
      try {
        expectCountsEqual(await d.totals(), proj.counts)
        const page = await d.records(100, 0)
        expect(page.rows.map((r) => r.project)).toEqual(Array(page.total).fill('proj'))
        expect(page.rows.some((r) => r.eventId === 'e3')).toBe(false) // proj-other 邻居
      } finally { await d.close() }

      const du = await openDrill({ dimension: 'project', value: '(unknown)' }, { identityView: 'member' })
      try {
        expectCountsEqual(await du.totals(), unknown.counts)
        const page = await du.records(100, 0)
        expect(page.rows.map((r) => r.eventId).sort()).toEqual(['e4', 'e5', 'e6', 'u1'])
        expect(page.rows.every((r) => r.project === '(unknown)')).toBe(true)
      } finally { await du.close() }

      // 不存在 → 0（exactCwdSet 存在但为空 → 1=0，绝不能退化成全量）
      const none = await openDrill({ dimension: 'project', value: '不存在的项目' }, { identityView: 'member' })
      try {
        expect((await none.totals()).calls).toBe(0)
        expect((await none.groups('provider'))).toEqual([])
        expect((await none.records(100, 0)).total).toBe(0)
      } finally { await none.close() }
    } finally { await s.close() }
  })

  test('项目白名单按基础筛选求：先收窄再看 project，结果与主表 by=project 同集合', async () => {
    await seedMain()
    const base: QueryFilter = { identityView: 'member', sources: ['codex'] }
    const s = await openDrill(undefined, base)
    try {
      const rows = await s.groups('project')
      // codex 事件：e2(D:\b\proj) 与 e7(D:\a\proj) 都折到 proj；e3(proj-other) 不在
      expect(rows.map((r) => [r.key, r.counts.calls])).toEqual([['proj', 2]])
      const d = await openDrill({ dimension: 'project', value: 'proj' }, base)
      try {
        expectCountsEqual(await d.totals(), rows[0]!.counts)
        expect((await d.records(100, 0)).rows.map((r) => r.eventId).sort()).toEqual(['e2', 'e7'])
      } finally { await d.close() }
    } finally { await s.close() }
  })

  test('project_alias：路径/仓库名/最长/分隔符边界/查看者覆盖与别名折到 (unknown)', async () => {
    const raw = openPortalDb(dbPath)
    try {
      insertRecords(raw, [
        usage('p1', 'D:\\a\\proj\\src', { usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 0, total: 10, calls: 1 } }),
        usage('p2', 'D:\\b\\proj\\src', { usage: { input: 2, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 0, total: 11, calls: 1 } }),
        usage('p3', 'D:\\a\\proj-sibling', { usage: { input: 3, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 0, total: 12, calls: 1 } }),
        usage('p4', 'D:\\z\\special', { usage: { input: 4, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 0, total: 13, calls: 1 } }),
        usage('p5', null, { usage: { input: 5, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 0, total: 14, calls: 1 } }),
      ])
    } finally { raw.close() }

    const projectMap: ProjectAliasMap = new Map([
      ['D:\\a\\proj', '路径工程'],
      ['proj', '仓库工程'],
      ['D:\\z\\special', '(unknown)'],
    ])
    const s = await openDrill(undefined, {}, { projectAliases: projectMap })
    try {
      const rows = await s.groups('project')
      expect(rows.map((r) => r.key).sort()).toEqual(['(unknown)', 'proj-sibling', '仓库工程', '路径工程'])
      expect(rows.find((r) => r.key === '路径工程')!.counts.calls).toBe(1) // p1 最长路径；不是仓库名规则
      expect(rows.find((r) => r.key === '仓库工程')!.counts.calls).toBe(1) // p2 repo-name；不是 p3（分隔符边界）
      expect(rows.find((r) => r.key === '(unknown)')!.counts.calls).toBe(2) // p4 别名折到 (unknown) + p5 null
      expect(rows.find((r) => r.key === 'proj-sibling')!.counts.calls).toBe(1)

      for (const key of ['路径工程', '仓库工程', '(unknown)', 'proj-sibling']) {
        const row = rows.find((r) => r.key === key)!
        const d = await openDrill({ dimension: 'project', value: key }, {}, { projectAliases: projectMap })
        try { expectCountsEqual(await d.totals(), row.counts) } finally { await d.close() }
      }
      // 别名是显示名而非原库区：按项目名字符串 'proj' 不能命中（没有规则的 cwd 才叫 proj）
      const d = await openDrill({ dimension: 'project', value: 'proj' }, {}, { projectAliases: projectMap })
      try { expect((await d.totals()).calls).toBe(0) } finally { await d.close() }
    } finally { await s.close() }

    // 人员规则覆盖：同一个 cwd 在另一个查看者的规则集下是「我的工程」
    const memberMap: ProjectAliasMap = new Map(projectMap).set('D:\\a\\proj', '我的工程')
    const my = await openDrill({ dimension: 'project', value: '我的工程' }, {}, { projectAliases: memberMap })
    try {
      expect((await my.totals()).calls).toBe(1)
    } finally { await my.close() }
    const other = await openDrill({ dimension: 'project', value: '我的工程' }, {}, { projectAliases: projectMap })
    try { expect((await other.totals()).calls).toBe(0) } finally { await other.close() }
  })

  test('查看者级 provider 别名：selector 用同一份规则求值', async () => {
    await seedMain()
    const memberAliases = aliasRulesOf([
      { scope: 'global', memberId: null, provider: 'acme', model: null, alias: 'Acme' },
      { scope: 'global', memberId: null, provider: 'alpha', model: null, alias: 'Acme' },
      { scope: 'global', memberId: null, provider: ANY_PROVIDER, model: 'm-shared', alias: '共享模型' },
      { scope: 'global', memberId: null, provider: 'beta', model: 'm-only', alias: 'Beta专属' },
      // 仅该查看者看到的 alpha 别名：与全局别名不同
      { scope: 'member', memberId: '00000000-0000-4000-8000-000000000999', provider: 'alpha', model: null, alias: '我的 Alpha' },
    ])
    const mine = await openDrill({ dimension: 'provider', value: '我的 Alpha' }, {}, { aliases: memberAliases })
    try {
      const page = await mine.records(100, 0)
      expect(page.total).toBe(1)
      expect(page.rows[0]!.eventId).toBe('e2')
    } finally { await mine.close() }
    const other = await openDrill({ dimension: 'provider', value: '我的 Alpha' }, {}, { aliases: MAIN_ALIASES })
    try { expect((await other.totals()).calls).toBe(0) } finally { await other.close() }
  })
})

describe('守恒与费用', () => {
  test('五维度 × 每个允许 split：行 / summary / records 四类 token + calls 相等（withCost）', async () => {
    await seedMain()
    await seedPrices()
    const dimensions: StatsDrillDimension[] = ['provider-model', 'model', 'provider', 'source', 'project']
    for (const dim of dimensions) {
      const s = await openDrill(undefined, {}, { withCost: true })
      let groupRows: QueryGroupRow[]
      try { groupRows = await s.groups(dim) } finally { await s.close() }
      expect(groupRows.length).toBeGreaterThan(0)
      for (const row of groupRows) {
        const selector: StatsDrillSelector = { dimension: dim, value: row.key }
        const d = await openDrill(selector, {}, { withCost: true })
        try {
          const [totals, costTotal] = await Promise.all([d.totals(), d.costTotals()])
          expectCountsEqual(totals, row.counts)
          expect(costTotal).not.toBeNull()
          const summaryCost = rowCostMap(costTotal!)
          // totalTokens 是四类之和（不含 reasoning）
          expect(costTotal!.totalTokens).toBe(totals.total)

          for (const split of STATS_DRILL_SPLITS[dim]) {
            if (split === 'records') {
              const page = await d.records(1000, 0)
              expect(page.total).toBe(totals.calls)
              const sum: TokenCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, calls: 0 }
              const amounts = new Map<string, number>()
              const tokens = new Map<string, number>()
              let unpriced = 0
              const seen = new Set<string>()
              for (const rec of page.rows) {
                expect(seen.has(rec.eventId)).toBe(false)
                seen.add(rec.eventId)
                sum.input += rec.input; sum.output += rec.output; sum.cacheRead += rec.cacheRead; sum.cacheWrite += rec.cacheWrite
                sum.total += rec.input + rec.output + rec.cacheRead + rec.cacheWrite
                sum.calls += 1
                const cost = rec.cost!
                expect(cost).toBeDefined()
                if (cost.currency === null) unpriced += rec.input + rec.output + rec.cacheRead + rec.cacheWrite
                else {
                  amounts.set(cost.currency, (amounts.get(cost.currency) ?? 0) + cost.amountMicro)
                  tokens.set(cost.currency, (tokens.get(cost.currency) ?? 0) + rec.input + rec.output + rec.cacheRead + rec.cacheWrite)
                }
              }
              expectCountsEqual(sum, totals)
              expect(unpriced).toBe(summaryCost.unpricedTokens)
              expect(amounts).toEqual(summaryCost.amounts)
              expect(tokens).toEqual(summaryCost.tokens)
              continue
            }

            const splitRows = await d.groups(split)
            expectCountsEqual(sumCounts(splitRows), totals)
            const costs = await d.costByGroup(split)
            for (const splitRow of splitRows) {
              const cost = costs.get(splitRow.key)
              expect(cost).toBeDefined()
              // 每个子行也有 cost 字段形状（costs 按币种，不跨币种）
              expect(cost!.totalTokens).toBe(splitRow.counts.total)
            }
            // 按与 service 行映射同一规则手工折叠：与 summary cost 逐项闭合
            const asRows: BreakdownRow[] = splitRows.map((r) => ({
              key: r.key,
              totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 0, cacheHitRate: 0,
              cost: costs.get(r.key),
            }))
            const summed = sumRowCost(asRows)
            expect(summed.amounts).toEqual(summaryCost.amounts)
            expect(summed.tokens).toEqual(summaryCost.tokens)
            expect(summed.pricedTokens).toBe(summaryCost.pricedTokens)
            expect(summed.unpricedTokens).toBe(summaryCost.unpricedTokens)
          }
        } finally { await d.close() }
      }
    }
  })

  test('withCost=false：不读价表、cost 字段全缺席（明细 cost 也没有）', async () => {
    await seedMain()
    await seedPrices()
    const d = await openDrill({ dimension: 'provider-model', value: 'open/router/org/model/v1' }, {}, { withCost: false })
    try {
      expect(await d.costTotals()).toBeNull()
      expect((await d.costByGroup('provider')).size).toBe(0)
      const page = await d.records(100, 0)
      expect(page.total).toBe(2)
      expect(page.rows.every((r) => !('cost' in r))).toBe(true)
    } finally { await d.close() }
  })

  test('records.project 来自同一 #projectOf；无 cwd → (unknown)，cwd 原值保留', async () => {
    await seedMain()
    const d = await openDrill({ dimension: 'project', value: '(unknown)' }, { identityView: 'member' })
    try {
      const page = await d.records(100, 0)
      expect(page.rows.every((r) => r.project === '(unknown)')).toBe(true)
      expect(page.rows.some((r) => r.cwd === null)).toBe(true)
      expect(page.rows.some((r) => r.cwd === '')).toBe(true)
      expect(page.rows.some((r) => r.cwd === 'D:\\x\\(unknown)')).toBe(true)
    } finally { await d.close() }
  })
})

describe('既有缺口回归与恒假条件', () => {
  test('groups(project) 传 normalize：带归一化模型子串筛选时项目行不再为空，且与金额键一致', async () => {
    await seedMain()
    await seedPrices()
    const filter: QueryFilter = { identityView: 'member', models: ['共享模型'] }
    const s = await openDrill(undefined, filter, { withCost: true })
    try {
      const totals = await s.totals()
      expect(totals.calls).toBe(2)
      const rows = await s.groups('project')
      expect(sumCounts(rows).calls).toBe(2)
      expect(rows.map((r) => r.key).sort()).toEqual(['proj', 'proj-other'])
      const costs = await s.costByGroup('project')
      expect([...costs.keys()].sort()).toEqual(rows.map((r) => r.key).sort())
      for (const row of rows) expect(costs.get(row.key)?.totalTokens).toBe(row.counts.total)
    } finally { await s.close() }
  })

  test('exactCwdSet 存在但为空 → 1=0；只包含 null 时正确用 cwd IS NULL', () => {
    const empty = buildWhere({ exactCwdSet: { values: [], includeNull: false } })
    expect(empty.sql).toContain('1 = 0')
    const onlyNull = buildWhere({ exactCwdSet: { values: [], includeNull: true } })
    expect(onlyNull.sql).toContain('cwd IS NULL')
    expect(onlyNull.sql).not.toContain('1 = 0')
    const mixed = buildWhere({ exactCwdSet: { values: ['a', 'b'], includeNull: true } })
    expect(mixed.sql).toContain('cwd IN ($exact_cwd_0, $exact_cwd_1)')
    expect(mixed.sql).toContain('OR cwd IS NULL')
    expect(mixed.params['$exact_cwd_0']).toBe('a')
    // 超限必须明确失败，绝不静默截断（少几个 cwd 就是少算几笔调用）
    expect(() => buildWhere({
      exactCwdSet: {
        values: Array.from({ length: MAX_EXACT_CWDS + 1 }, (_, i) => `cwd-${i}`),
        includeNull: false,
      },
    })).toThrow(DrillScopeTooLargeError)
  })

  test('exact provider-model 的 SQL 用与分组相同的方言拼接（SQLite || / MySQL CONCAT）', async () => {
    const { MYSQL_DIALECT, SQLITE_DIALECT } = await import('../src/db/dialect.js')
    const lite = buildWhere({ exactProviderModel: 'p/m' }, undefined, SQLITE_DIALECT)
    const my = buildWhere({ exactProviderModel: 'p/m' }, undefined, MYSQL_DIALECT)
    expect(lite.sql).toContain('||')
    expect(my.sql).toContain('CONCAT(')
    expect(my.sql).not.toContain('||')
  })
})

describe('cube 开/关逐位一致（exact 条件不进 pushed，由外层归一化表达式筛）', () => {
  test('五种 selector 在 cube 回填后与禁用 cube 的原始结果一致', async () => {
    await seedMain()
    await seedPrices()
    const store = await openPortalStore(TARGET())
    try {
      const backfilled = await backfillCube(store)
      expect(backfilled.caughtUp).toBe(true)

      const base: QueryFilter = { identityView: 'member' }
      const selectors: StatsDrillSelector[] = [
        { dimension: 'provider', value: 'Acme' },
        { dimension: 'model', value: '共享模型' },
        { dimension: 'provider-model', value: 'open/router/org/model/v1' },
        { dimension: 'source', value: 'trae' },
        { dimension: 'project', value: 'proj' },
      ]
      for (const selector of selectors) {
        const effective = await applyDrillSelector(store, base, selector, MAIN_ALIASES, undefined)
        const snap = async (disableCube: boolean) => {
          const s = new PortalStatsSession({
            store, target: TARGET(), filter: effective, aliases: MAIN_ALIASES,
            withCost: true, disableCube,
          })
          // ⚠️ 这里共享同一个 store：不要对快照 session 调 close()（那会真关掉
          // SQLite 连接，第二个快照就报「上报库连接已关闭」）。统一由外层 close。
          return {
            totals: await s.totals(),
            cost: await s.costTotals(),
            records: await s.records(100, 0),
            provider: await s.groups('provider'),
            model: await s.groups('model'),
            source: await s.groups('source'),
            project: await s.groups('project'),
            providerModel: await s.groups('provider-model'),
            providerCost: [...await s.costByGroup('provider')].sort(([a], [b]) => a.localeCompare(b)),
          }
        }
        expect(await snap(false)).toEqual(await snap(true))
      }
    } finally { await store.close() }
  })
})
