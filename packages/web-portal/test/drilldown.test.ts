/** 用量分布行下钻：请求契约、状态机、主表刷新与竞态。 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia'
import { nextTick } from 'vue'
import type {
  BreakdownRow,
  RecordRow,
  RecordsResponse,
  StatsDrillDimension,
  StatsDrilldownResponse,
  StatsDrillSplitBy,
  StatsDrillSummary,
  StatsWindow,
} from '@ai-token-report/shared'
import { DRILLDOWN_RECORD_PAGE_SIZE } from '../src/api/portal.js'
import { useDrilldownStore, drilldownConservationError } from '../src/stores/drilldown.js'
import { useDashboardStore } from '../src/stores/dashboard.js'
import { useSessionStore } from '../src/stores/session.js'
import {
  breakdownRowKey,
  drillSplitOptions,
  drillSplitRowLabelOf,
  drillTitleFor,
} from '../src/types/portal.js'

const originalFetch = globalThis.fetch
let pinia: Pinia

const WINDOW_A: StatsWindow = { from: 1000, to: 2000, label: '测试窗口' }
const WINDOW_B: StatsWindow = { from: 5000, to: 6000, label: '新窗口' }
const SUMMARY: StatsDrillSummary = {
  totalTokens: 100,
  inputTokens: 10,
  outputTokens: 20,
  cacheReadTokens: 60,
  cacheWriteTokens: 10,
  calls: 45,
  cacheHitRate: 0.9,
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function respond(
  handler: (url: URL) => Response | Promise<Response>,
): void {
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = new URL(String(input), 'http://test')
    return Promise.resolve(handler(url))
  }) as typeof fetch
}

function signIn(role: 'admin' | 'member' = 'admin'): void {
  const session = useSessionStore()
  session.identity = {
    member_id: '00000000-0000-4000-8000-000000000001',
    name: '测试成员',
    username: 'test-user',
    role,
    permissions: ['stats:read'],
  }
  session.generation++
  session.initialized = true
}

function rowBase(overrides: Partial<BreakdownRow> = {}): BreakdownRow {
  return {
    key: 'acme',
    totalTokens: 100,
    inputTokens: 10,
    outputTokens: 20,
    cacheReadTokens: 60,
    cacheWriteTokens: 10,
    calls: 45,
    cacheHitRate: 0.9,
    ...overrides,
  }
}

function rowFor(
  dimension: StatsDrillDimension,
  value: string,
  overrides: Partial<BreakdownRow> = {},
): BreakdownRow {
  return rowBase({
    key: value,
    selector: { dimension, value },
    ...overrides,
  })
}

function subRow(overrides: Partial<BreakdownRow> = {}): BreakdownRow {
  return rowBase({
    key: '00000000-0000-4000-8000-000000000002',
    label: '张三',
    member_id: '00000000-0000-4000-8000-000000000002',
    group_names: ['研发组'],
    ...overrides,
  })
}

function recordRow(index: number): RecordRow {
  return {
    eventId: `e-${index}`,
    sessionId: 's-1',
    seq: index,
    ts: 1000 + index,
    userId: 'u-1',
    provider: 'acme',
    model: 'm-1',
    source: 'dsh',
    totalTokens: 1,
    inputTokens: 1,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cwd: 'D:/work/demo',
    project: 'demo',
  }
}

function windowOf(url: URL): StatsWindow {
  const fromRaw = url.searchParams.get('from')
  const toRaw = url.searchParams.get('to')
  const from = fromRaw === null ? null : Number(fromRaw)
  const to = toRaw === null ? null : Number(toRaw)
  if (from === WINDOW_B.from && to === WINDOW_B.to)
    return { ...WINDOW_B }
  return { from, to, label: '测试窗口' }
}

function standardResponse(
  url: URL,
  options: {
    summary?: StatsDrillSummary
    rows?: BreakdownRow[]
    records?: RecordsResponse
  } = {},
): StatsDrilldownResponse {
  const selector = {
    dimension: url.searchParams.get('drill_dimension') as StatsDrillDimension,
    value: url.searchParams.get('drill_value') ?? '',
  }
  const splitBy = (
    url.searchParams.get('split_by') ?? 'user'
  ) as StatsDrillSplitBy
  const summary = options.summary ?? SUMMARY
  if (splitBy === 'records') {
    const offset = Number(url.searchParams.get('offset') ?? '0')
    const limit = Number(url.searchParams.get('limit') ?? DRILLDOWN_RECORD_PAGE_SIZE)
    const records =
      options.records ??
      {
        total: summary.calls,
        limit,
        offset,
        rows: Array.from(
          { length: Math.max(0, Math.min(limit, summary.calls - offset)) },
          (_, i) => recordRow(offset + i),
        ),
      }
    return {
      selector,
      split_by: splitBy,
      summary,
      records,
      window: windowOf(url),
    }
  }
  return {
    selector,
    split_by: splitBy,
    summary,
    rows: options.rows ?? [subRow()],
    window: windowOf(url),
  }
}

function collectUrls(
  handler: (url: URL) => Response | Promise<Response>,
): URL[] {
  const urls: URL[] = []
  respond((url) => {
    urls.push(url)
    return handler(url)
  })
  return urls
}

async function flush(predicate: () => boolean = () => true): Promise<void> {
  for (let i = 0; i < 60; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()
    if (predicate()) return
  }
  throw new Error('等待条件超时')
}

function seedDashboard(
  row: BreakdownRow,
  window: StatsWindow = WINDOW_A,
): ReturnType<typeof useDashboardStore> {
  const dashboard = useDashboardStore()
  dashboard.section = 'analysis'
  dashboard.breakdownBy = row.selector!.dimension
  dashboard.breakdown = {
    by: row.selector!.dimension,
    rows: [row],
    window: { ...window },
  }
  return dashboard
}

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  try {
    localStorage.clear()
  } catch {
    /* SSR / Node 无 localStorage */
  }
})

afterEach(() => {
  disposePinia(pinia)
  globalThis.fetch = originalFetch
})

describe('下钻矩阵与展示辅助', () => {
  test('子视图只来自 shared 的 STATS_DRILL_SPLITS，固定维度不重复且默认按人员', () => {
    expect(drillSplitOptions('provider-model').map((o) => o.value)).toEqual([
      'user',
      'project',
      'source',
      'records',
    ])
    expect(drillSplitOptions('model').map((o) => o.value)).toEqual([
      'user',
      'project',
      'provider',
      'source',
      'records',
    ])
    expect(drillSplitOptions('provider').map((o) => o.value)).toEqual([
      'user',
      'project',
      'model',
      'source',
      'records',
    ])
    expect(drillSplitOptions('source').map((o) => o.value)).toEqual([
      'user',
      'project',
      'provider',
      'model',
      'records',
    ])
    expect(drillSplitOptions('project').map((o) => o.value)).toEqual([
      'user',
      'provider',
      'model',
      'source',
      'records',
    ])
    expect(drillSplitOptions('model').map((o) => o.label)).toEqual([
      '按人员',
      '按项目',
      '按厂商',
      '按来源',
      '调用明细',
    ])
    expect(drillSplitOptions('provider')[2]?.columnLabel).toBe('模型')
  })

  test('标题沿用主表显示文本；行键优先 selector；来源翻译只影响展示', () => {
    expect(drillTitleFor('provider-model', 'open/router/org/model/v1')).toBe(
      '用量下钻 · 厂商 / 模型 · open/router/org/model/v1',
    )
    const selected = rowFor('source', 'codex', { key: 'codex' })
    expect(breakdownRowKey(selected)).toBe('source\u0000codex')
    expect(breakdownRowKey(rowBase({ key: 'old-key' }))).toBe('old-key')
    expect(drillSplitRowLabelOf('source')?.({ ...rowBase(), key: 'codex' })).toBe(
      'Codex',
    )
    expect(drillSplitRowLabelOf('user')?.(subRow())).toContain('张三')
    expect(drillSplitRowLabelOf('project')).toBeUndefined()
  })

  test('守恒校验只用于暴露不一致，不生成展示值', () => {
    expect(drilldownConservationError(SUMMARY, [subRow()])).toBeNull()
    expect(
      drilldownConservationError(SUMMARY, [subRow({ calls: 44 })]),
    ).toContain('calls')
    expect(drilldownConservationError(SUMMARY, [])).toContain('totalTokens')
  })
})

describe('打开与请求契约', () => {
  test('默认按人员，继承基础筛选与绝对窗口、不带 period，selector 原样回传', async () => {
    signIn('admin')
    const dashboard = useDashboardStore()
    dashboard.section = 'analysis'
    dashboard.filters = {
      ...dashboard.filters,
      period: 'last7d',
      providers: ['acme'],
      sources: ['codex'],
      groups: ['g1'],
      users: ['member-a'],
      model: 'qwen',
    }
    const clicked = rowFor('provider', 'acme')
    dashboard.breakdownBy = 'provider'
    dashboard.breakdown = {
      by: 'provider',
      rows: [clicked],
      window: { ...WINDOW_A },
    }
    const urls = collectUrls((url) => json(standardResponse(url)))
    const drill = useDrilldownStore()

    expect(await drill.openDrill(clicked)).toBe(true)
    expect(drill.open).toBe(true)
    expect(drill.splitBy).toBe('user')
    expect(drill.summary?.calls).toBe(45)
    expect(drill.rows).toHaveLength(1)
    expect(drill.loading).toBe(false)
    expect(drill.error).toBeNull()
    expect(urls).toHaveLength(1)
    const url = urls[0]!
    expect(url.pathname).toBe('/api/v1/stats/drilldown')
    expect(url.searchParams.get('period')).toBeNull()
    expect(url.searchParams.get('from')).toBe('1000')
    expect(url.searchParams.get('to')).toBe('2000')
    expect(url.searchParams.get('identity_view')).toBe('member')
    expect(url.searchParams.getAll('provider')).toEqual(['acme'])
    expect(url.searchParams.get('model')).toBe('qwen')
    expect(url.searchParams.getAll('source')).toEqual(['codex'])
    expect(url.searchParams.getAll('group_id')).toEqual(['g1'])
    expect(url.searchParams.getAll('member_id')).toEqual(['member-a'])
    expect(url.searchParams.get('drill_dimension')).toBe('provider')
    expect(url.searchParams.get('drill_value')).toBe('acme')
    expect(url.searchParams.get('split_by')).toBe('user')
    expect(url.searchParams.has('limit')).toBe(false)
    expect(url.searchParams.has('offset')).toBe(false)

    // 打开抽屉不改主表任何状态（也不调用主表 load）。
    expect(dashboard.breakdownBy).toBe('provider')
    expect(dashboard.filters.period).toBe('last7d')
    expect(dashboard.page).toBe(1)
    expect(dashboard.breakdown.rows).toHaveLength(1)
  })

  test('selector.value 原样回传：含斜杠、逗号、百分号、空格也不拆不 trim', async () => {
    signIn('admin')
    const value = 'open/router/org/model/v1, 100% x_y '
    const clicked = rowFor('provider-model', value, { key: value })
    seedDashboard(clicked)
    const urls = collectUrls((url) => json(standardResponse(url)))
    const drill = useDrilldownStore()
    expect(await drill.openDrill(clicked)).toBe(true)
    expect(urls[0]!.searchParams.get('drill_dimension')).toBe('provider-model')
    expect(urls[0]!.searchParams.get('drill_value')).toBe(value)
    expect(drill.valueLabel).toBe(value)
  })

  test('旧服务端缺少 selector 或 breakdown.window 时不打开、不发请求', async () => {
    signIn('admin')
    const dashboard = useDashboardStore()
    dashboard.section = 'analysis'
    const withSelector = rowFor('provider', 'acme')
    const { selector: _selector, ...withoutSelector } = withSelector
    const urls = collectUrls((url) => json(standardResponse(url)))
    const drill = useDrilldownStore()

    dashboard.breakdownBy = 'provider'
    dashboard.breakdown = { by: 'provider', rows: [withSelector] }
    expect(await drill.openDrill(withSelector)).toBe(false)

    dashboard.breakdown = { by: 'provider', rows: [withSelector], window: { ...WINDOW_A } }
    expect(await drill.openDrill(withoutSelector as BreakdownRow)).toBe(false)
    expect(drill.open).toBe(false)
    expect(urls).toHaveLength(0)
  })

  test('drilldown 回显的绝对区间 label 不覆盖主表标签（条件区仍显示「测试窗口」）', async () => {
    signIn('admin')
    const clicked = rowFor('provider', 'acme')
    seedDashboard(clicked)
    respond((url) =>
      json({
        ...standardResponse(url),
        window: {
          from: WINDOW_A.from,
          to: WINDOW_A.to,
          label: '2026-01-01 00:00:00 ~ 2026-01-02 00:00:00',
        },
      }),
    )
    const drill = useDrilldownStore()
    await drill.openDrill(clicked)
    expect(drill.windowSnapshot).toEqual(WINDOW_A)
    expect(drill.windowSnapshot?.label).toBe('测试窗口')
  })
})

describe('子视图、分页与竞态', () => {
  test('固定维度不可选；切到调用明细按服务端分页（limit=20），页码越界夹回', async () => {
    signIn('admin')
    const clicked = rowFor('provider', 'acme')
    const dashboard = seedDashboard(clicked)
    let summaryNow = SUMMARY
    const urls = collectUrls((url) =>
      json(standardResponse(url, { summary: summaryNow })),
    )
    const drill = useDrilldownStore()
    await drill.openDrill(clicked)
    urls.length = 0

    await drill.setSplit('provider')
    expect(urls).toHaveLength(0)
    expect(drill.splitBy).toBe('user')

    await drill.setSplit('records')
    expect(drill.splitBy).toBe('records')
    expect(urls).toHaveLength(1)
    expect(urls[0]!.searchParams.get('split_by')).toBe('records')
    expect(urls[0]!.searchParams.get('limit')).toBe('20')
    expect(urls[0]!.searchParams.get('offset')).toBe('0')
    expect(urls[0]!.searchParams.get('from')).toBe('1000')
    expect(urls[0]!.searchParams.get('drill_value')).toBe('acme')
    expect(drill.recordPage).toBe(1)
    expect(drill.records?.rows).toHaveLength(20)
    expect(drill.summary?.calls).toBe(45)

    urls.length = 0
    await drill.setRecordPage(2)
    expect(drill.recordPage).toBe(2)
    expect(urls[0]!.searchParams.get('offset')).toBe('20')
    expect(drill.records?.rows[0]?.eventId).toBe('e-20')

    // 下一次响应里 total 变小：当前页越界应夹到末页并只重取一次。
    summaryNow = { ...SUMMARY, calls: 21 }
    urls.length = 0
    await drill.setRecordPage(3)
    expect(urls.length).toBe(2)
    expect(urls[0]!.searchParams.get('offset')).toBe('40')
    expect(urls[1]!.searchParams.get('offset')).toBe('20')
    expect(drill.recordPage).toBe(2)
    expect(drill.records?.total).toBe(21)
    expect(drill.records?.rows).toHaveLength(1)
    expect(drill.consistencyError).toBeNull()
    expect(dashboard.page).toBe(1)
  })

  test('快速换行、切子视图、关闭后迟到的响应不落状态', async () => {
    signIn('admin')
    const acme = rowFor('provider', 'acme')
    const beta = rowFor('provider', 'beta')
    const dashboard = seedDashboard(acme)
    dashboard.breakdown.rows = [acme, beta]
    const waiting = new Map<string, ReturnType<typeof deferred<Response>>>()
    respond((url) => {
      const value = url.searchParams.get('drill_value') ?? ''
      if (value === 'acme') {
        const d = deferred<Response>()
        waiting.set('acme', d)
        return d.promise
      }
      return json(standardResponse(url))
    })
    const drill = useDrilldownStore()
    const first = drill.openDrill(acme)
    expect(drill.selector?.value).toBe('acme')
    const second = drill.openDrill(beta)
    await second
    expect(drill.selector?.value).toBe('beta')
    expect(drill.summary?.calls).toBe(45)
    waiting.get('acme')!.resolve(json({}))
    await first
    expect(drill.selector?.value).toBe('beta')
    expect(drill.summary?.calls).toBe(45)

    // 子视图请求在途时关闭：迟到结果不能把抽屉重新打开或写回数据。
    const pending = deferred<Response>()
    respond((url) => {
      if (url.searchParams.get('split_by') === 'project')
        return pending.promise
      return json(standardResponse(url))
    })
    const pendingSplit = drill.setSplit('project')
    drill.close()
    pending.resolve(json({}))
    await pendingSplit
    expect(drill.open).toBe(false)
    expect(drill.selector).toBeNull()
    expect(drill.summary).toBeNull()
    expect(drill.rows).toEqual([])
  })
})

describe('筛选变化、主表刷新与生命周期', () => {
  test('主表筛选 / 时间窗 / 分布页签 / 离开分析页变化即关闭，不动主表状态', async () => {
    signIn('admin')
    const clicked = rowFor('provider', 'acme')
    const dashboard = seedDashboard(clicked)
    collectUrls((url) => json(standardResponse(url)))
    const drill = useDrilldownStore()
    const mainRef = dashboard.breakdown

    await drill.openDrill(clicked)
    dashboard.filters = { ...dashboard.filters, providers: ['other'] }
    await nextTick()
    expect(drill.open).toBe(false)
    expect(dashboard.filters.providers).toEqual(['other'])
    expect(dashboard.breakdown).toBe(mainRef)
    expect(dashboard.page).toBe(1)

    await drill.openDrill(clicked)
    dashboard.filters = { ...dashboard.filters, period: 'today' }
    await nextTick()
    expect(drill.open).toBe(false)

    await drill.openDrill(clicked)
    dashboard.breakdownBy = 'model'
    await nextTick()
    expect(drill.open).toBe(false)

    await drill.openDrill(clicked)
    dashboard.section = 'records'
    await nextTick()
    expect(drill.open).toBe(false)
  })

  test('同范围主表刷新：用新 window 重取当前 split / 明细页并保留页码', async () => {
    signIn('admin')
    const clicked = rowFor('provider', 'acme')
    const dashboard = seedDashboard(clicked)
    const urls = collectUrls((url) => json(standardResponse(url)))
    const drill = useDrilldownStore()
    await drill.openDrill(clicked)
    await drill.setSplit('records')
    await drill.setRecordPage(2)
    urls.length = 0

    dashboard.breakdown = {
      by: 'provider',
      rows: [clicked],
      window: { ...WINDOW_B },
    }
    await flush(() => urls.length === 1 && !drill.refreshing && !drill.loading)
    expect(urls).toHaveLength(1)
    const url = urls[0]!
    expect(url.searchParams.get('from')).toBe('5000')
    expect(url.searchParams.get('to')).toBe('6000')
    expect(url.searchParams.get('period')).toBeNull()
    expect(url.searchParams.get('split_by')).toBe('records')
    expect(url.searchParams.get('offset')).toBe('20')
    expect(drill.splitBy).toBe('records')
    expect(drill.recordPage).toBe(2)
    expect(drill.windowSnapshot?.label).toBe('新窗口')
    expect(drill.notLatest).toBe(false)
  })

  test('同范围刷新后主表没有该行：清掉旧数据进入“当前条件下该行已无数据”空态', async () => {
    signIn('admin')
    const clicked = rowFor('provider', 'acme')
    const dashboard = seedDashboard(clicked)
    const urls = collectUrls((url) => json(standardResponse(url)))
    const drill = useDrilldownStore()
    await drill.openDrill(clicked)
    expect(drill.summary?.calls).toBe(45)
    urls.length = 0

    dashboard.breakdown = { by: 'provider', rows: [], window: { ...WINDOW_B } }
    await flush(() => drill.rowMissing)
    expect(drill.rowMissing).toBe(true)
    expect(drill.summary).toBeNull()
    expect(drill.rows).toEqual([])
    expect(drill.error).toBeNull()
    expect(drill.loading).toBe(false)
    expect(urls).toHaveLength(0)
  })

  test('同范围刷新失败：保留旧数据标非最新；重试沿用新 window 且不重置 split / 页码', async () => {
    signIn('admin')
    const clicked = rowFor('provider', 'acme')
    const dashboard = seedDashboard(clicked)
    let fail = false
    const urls = collectUrls((url) =>
      fail ? json({ reason: '暂时不可用' }, 503) : json(standardResponse(url)),
    )
    const drill = useDrilldownStore()
    await drill.openDrill(clicked)
    await drill.setSplit('records')
    await drill.setRecordPage(2)
    urls.length = 0
    fail = true
    dashboard.breakdown = {
      by: 'provider',
      rows: [clicked],
      window: { ...WINDOW_B },
    }
    await flush(() => drill.notLatest)
    expect(drill.notLatest).toBe(true)
    expect(drill.summary?.calls).toBe(45)
    expect(drill.error).toContain('服务端暂未就绪')
    expect(drill.splitBy).toBe('records')
    expect(drill.recordPage).toBe(2)
    expect(urls[0]!.searchParams.get('from')).toBe('5000')

    fail = false
    urls.length = 0
    await drill.retry()
    expect(drill.notLatest).toBe(false)
    expect(drill.error).toBeNull()
    expect(urls).toHaveLength(1)
    expect(urls[0]!.searchParams.get('from')).toBe('5000')
    expect(urls[0]!.searchParams.get('split_by')).toBe('records')
    expect(urls[0]!.searchParams.get('offset')).toBe('20')
    expect(drill.splitBy).toBe('records')
    expect(drill.recordPage).toBe(2)
  })

  test('主表刷新失败也会把抽屉标成非最新（仍保留上次成功数据）', async () => {
    signIn('admin')
    const clicked = rowFor('provider', 'acme')
    const dashboard = seedDashboard(clicked)
    collectUrls((url) => json(standardResponse(url)))
    const drill = useDrilldownStore()
    await drill.openDrill(clicked)
    dashboard.error = '主表刷新失败'
    await nextTick()
    expect(drill.notLatest).toBe(true)
    expect(drill.error).toBe('主表刷新失败')
    expect(drill.summary?.calls).toBe(45)
  })

  test('汇总 calls=0 进入行已无数据空态；拆分行与汇总不守恒暴露一致性错误', async () => {
    signIn('admin')
    const clicked = rowFor('provider', 'acme')
    seedDashboard(clicked)
    let mode: 'zero' | 'mismatch' = 'zero'
    const zeroSummary: StatsDrillSummary = {
      ...SUMMARY,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      calls: 0,
    }
    collectUrls((url) =>
      json(
        mode === 'zero'
          ? standardResponse(url, { summary: zeroSummary, rows: [] })
          : standardResponse(url, { summary: SUMMARY, rows: [subRow({ calls: 44 })] }),
      ),
    )
    const drill = useDrilldownStore()
    await drill.openDrill(clicked)
    expect(drill.rowMissing).toBe(true)
    expect(drill.summary).toBeNull()
    expect(drill.error).toBeNull()
    expect(drill.consistencyError).toBeNull()

    mode = 'mismatch'
    await drill.openDrill(clicked)
    expect(drill.rowMissing).toBe(false)
    expect(drill.summary?.calls).toBe(45)
    expect(drill.consistencyError).toContain('calls')
  })

  test('401 走会话过期并关闭；身份代次变化清理抽屉', async () => {
    signIn('admin')
    const clicked = rowFor('provider', 'acme')
    seedDashboard(clicked)
    respond(() => json({ reason: '登录失效' }, 401))
    const drill = useDrilldownStore()
    await drill.openDrill(clicked)
    expect(useSessionStore().signedIn).toBe(false)
    expect(drill.open).toBe(false)
    expect(drill.summary).toBeNull()
  })

  test('身份 generation 变化时关闭并丢弃在途数据', async () => {
    signIn('admin')
    const clicked = rowFor('provider', 'acme')
    seedDashboard(clicked)
    collectUrls((url) => json(standardResponse(url)))
    const drill = useDrilldownStore()
    await drill.openDrill(clicked)
    expect(drill.open).toBe(true)
    useSessionStore().generation++
    await nextTick()
    expect(drill.open).toBe(false)
    expect(drill.selector).toBeNull()
    expect(drill.summary).toBeNull()
  })
})
