/** 状态回归：真实 Store + 可控 HTTP 响应，覆盖权限、会话竞态和查询契约。 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia'
import { useSessionStore } from '../src/stores/session.js'
import { buildFilter, useDashboardStore } from '../src/stores/dashboard.js'
import { useMembersStore } from '../src/stores/members.js'
import {
  BREAKDOWN_TABS,
  breakdownColumnLabel,
  breakdownRowLabelOf,
  periodReadyForQuery,
} from '../src/types/portal.js'
import type { BreakdownRow } from '@ai-token-report/shared'
import { assistantDashboardFilters } from '../src/utils/assistantNavigation.js'
import { createGroup, issueMember, updateMember, updateRoles } from '../src/api/admin.js'

const originalFetch = globalThis.fetch
let pinia: Pinia
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status })
const loginInput = {
  username: 'test-user',
  password: 'test-password',
  captcha_id: 'test-captcha',
  captcha: '1234',
}
const overview = {
  range: { from: null, to: null, label: '最近 7 天' },
  totalTokens: 101,
  calls: 1,
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function respond(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): void {
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(handler(String(input), init))) as typeof fetch
}
function signIn(role: 'admin' | 'member' = 'member'): void {
  const session = useSessionStore()
  session.identity = { member_id: '00000000-0000-4000-8000-000000000001', name: '测试成员', username: 'test-user', role,
    permissions: role === 'admin' ? ['members:read', 'members:manage', 'tokens:manage', 'roles:read', 'groups:read'] : ['stats:read'] }
  session.generation++
  session.initialized = true
}
beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  // ★ 自定义供应商存在**本机**（`localStorage`）里：用例之间必须清干净，
  //   否则上一个用例手输的名字会漏进下一个的候选 —— 而失败信息看起来毫不相关。
  try {
    localStorage.clear()
  } catch {
    /* 没有 localStorage 的环境（Node / SSR）无需清理 */
  }
})
afterEach(() => {
  disposePinia(pinia)
  globalThis.fetch = originalFetch
})

describe('登录状态', () => {
  test('★ 数据范围只认内置管理员角色（不是权限码，缺 role 一律按 member）', async () => {
    respond(() =>
      json({ ok: true, viewer: { name: '服务端姓名', username: 'test-user' } }),
    )
    const session = useSessionStore()
    expect(await session.signIn(loginInput)).toBe(true)
    // 缺 `role` = 按 member 处理 → 只看自己。宁可少画一个下拉，也不要让人
    // 以为自己能筛别人（服务端那边同样会收窄，不会返回别人的数据）。
    expect(session.scopedToSelf).toBe(true)
    // ★ 与 `isAdmin`（= 有 `members:read`）**刻意不是同一个判据**：
    //   这里给足人员目录权限，但角色仍是 member ⇒ 数据范围照旧只有自己。
    session.identity = { name: '名册查看者', username: 'roster', role: 'member', permissions: ['members:read'] }
    expect(session.isAdmin).toBe(true)
    expect(session.scopedToSelf).toBe(true)
    session.identity = { name: '管理员', username: 'admin', role: 'admin', permissions: [] }
    expect(session.scopedToSelf).toBe(false)
  })
  test('登录使用同源 Cookie 和防跨站请求头，不发送 Bearer Token', async () => {
    let captured: RequestInit | undefined
    respond((_url, init) => {
      captured = init
      return json({ ok: true, viewer: { name: '成员', username: 'member' } })
    })
    expect(await useSessionStore().signIn(loginInput)).toBe(true)
    expect(captured?.credentials).toBe('same-origin')
    expect(new Headers(captured?.headers).get('x-portal-request')).toBe('1')
    expect(new Headers(captured?.headers).has('authorization')).toBe(false)
    expect(JSON.parse(String(captured?.body))).toEqual(loginInput)
  })
  test('恢复会话请求去重，角色来自服务端', async () => {
    let calls = 0
    respond(() => {
      calls++
      return json({
        ok: true,
        viewer: { name: '成员', username: 'member', role: 'member' },
      })
    })
    const session = useSessionStore()
    await Promise.all([session.restore(), session.restore()])
    expect(calls).toBe(1)
    expect(session.signedIn).toBe(true)
    expect(session.isAdmin).toBe(false)
  })
  test('退出失败明确提示，服务端确认退出后才清理会话', async () => {
    signIn()
    respond(() => json({ reason: '暂时不可用' }, 503))
    const session = useSessionStore()
    expect(await session.signOut()).toBe(false)
    expect(session.signedIn).toBe(true)
    expect(session.error).toContain('退出未完成')
    respond(() => json({ ok: true }))
    expect(await session.signOut()).toBe(true)
    expect(session.signedIn).toBe(false)
  })
  test('使用服务端姓名，角色缺省为 member', async () => {
    respond(() =>
      json({ ok: true, viewer: { name: '服务端姓名', username: 'test-user' } }),
    )
    const session = useSessionStore()
    expect(await session.signIn(loginInput)).toBe(true)
    expect(session.identity).toEqual({
      name: '服务端姓名',
      username: 'test-user',
      role: 'member',
    })
    expect(session.isAdmin).toBe(false)
  })
  test('退出后到达的成功校验不能恢复会话', async () => {
    const response = deferred<Response>()
    respond(() => response.promise)
    const session = useSessionStore()
    const pending = session.signIn(loginInput)
    session.expire()
    response.resolve(
      json({
        ok: true,
        viewer: { name: '管理员', username: 'test-user', role: 'admin' },
      }),
    )
    expect(await pending).toBe(false)
    expect(session.signedIn).toBe(false)
    expect(session.checking).toBe(false)
  })
  test('HTTP 200 的业务失败与空响应都不登录', async () => {
    respond(() =>
      json({ ok: false, registered: true, reason: '用户名或密码错误' }),
    )
    const session = useSessionStore()
    expect(await session.signIn(loginInput)).toBe(false)
    expect(session.error).toBe('用户名或密码错误')
    respond(() => json(null))
    expect(await session.signIn(loginInput)).toBe(false)
  })
})

describe('统计状态', () => {
  test('名册可用时筛人总览只取一份人员金额排行，明细页不为候选聚合', async () => {
    signIn('admin')
    const urls: URL[] = []
    respond((raw) => {
      const url = new URL(raw, 'http://test')
      urls.push(url)
      if (url.pathname.endsWith('/members')) return json({ members: [
        { member_id: 'selected', name: '张三', status: 'active', group_ids: [] },
        { member_id: 'other', name: '李四', status: 'active', group_ids: [] },
      ] })
      if (url.pathname.endsWith('/overview')) return json(overview)
      return json({ rows: [{ key: 'selected' }], points: [], groups: [], providers: [], sources: [], total: 0 })
    })
    const dashboard = useDashboardStore()
    dashboard.filters.users = ['selected']
    await dashboard.activate('overview')
    const userQueries = () => urls.filter((u) => u.pathname.endsWith('/breakdown') && u.searchParams.get('by') === 'user')
    expect(userQueries()).toHaveLength(1)
    expect(userQueries()[0]!.searchParams.get('member_id')).toBe('selected')
    expect(dashboard.userOptions.map((row) => row.key)).toEqual(['selected', 'other'])
    urls.length = 0
    await dashboard.load(true)
    expect(urls).toHaveLength(4)
    expect(userQueries()).toHaveLength(1)
    urls.length = 0
    await dashboard.activate('records')
    expect(urls.map((u) => u.pathname.split('/').at(-1)).sort()).toEqual(['overview', 'records'])
  })
  test('未登录时不查询统计接口', async () => {
    let calls = 0
    respond(() => {
      ++calls
      return json({})
    })
    await useDashboardStore().activate('overview')
    expect(calls).toBe(0)
  })
  test('全员排行复用候选请求，筛人后仍保留完整候选', async () => {
    // ★ 用人筛选的断言必须用**管理员**身份：只看自己的身份不会把人员筛选
    //   留在查询里（服务端一律收窄，见 `数据范围` 那条用例）。
    signIn('admin')
    const urls: URL[] = []
    respond((raw) => {
      const url = new URL(raw, 'http://test')
      urls.push(url)
      if (url.pathname.endsWith('overview')) return json(overview)
      if (url.pathname.endsWith('series')) return json({ points: [] })
      if (url.pathname.endsWith('/api/v1/stats/members')) return json({ members: [] })
      return json({ rows: url.searchParams.has('member_id')
        ? [{ key: 'selected' }]
        : [{ key: 'selected' }, { key: 'other' }] })
    })
    const dashboard = useDashboardStore()
    await dashboard.activate('overview')
    // 总览一轮 8 个请求：指标、人员候选（用量）、分组候选、**人员名册**、
    // **供应商目录**、**来源目录**、趋势、分组排行。
    // ★ 分组候选走看板接口 `/api/v1/stats/groups`（`stats:read`），
    //   不是管理接口 `/api/v1/admin/groups`（那是 `groups:read`）。
    // ★ 人员名册同理走 `/api/v1/stats/members`：它是「窗口内没有用量的人」
    //   唯一的来源（只从用量行里取候选时，选了分组下拉会整个空掉）。
    // ★ 供应商目录走 `/api/v1/stats/providers`：下拉要能列出「库里出现过的
    //   供应商名」，而不是只列当前窗口里用过的。
    // ★ 来源目录走 `/api/v1/stats/sources`：来源是**受控枚举**，
    //   候选 = 本进程注册的来源 ∪ 库里出现过的值（所以本机没跑过 Codex 时
    //   下拉里也有 Codex，选中即如实的 0 行）。
    expect(urls).toHaveLength(8)
    expect(urls.filter((url) => url.pathname.endsWith('/api/v1/stats/groups'))).toHaveLength(1)
    expect(urls.filter((url) => url.pathname.endsWith('/api/v1/stats/members'))).toHaveLength(1)
    expect(urls.filter((url) => url.pathname.endsWith('/api/v1/stats/providers'))).toHaveLength(1)
    expect(urls.filter((url) => url.pathname.endsWith('/api/v1/stats/sources'))).toHaveLength(1)
    const by = (url: URL, value: string) =>
      url.pathname.endsWith('breakdown') && url.searchParams.get('by') === value
    // ★ 全员排行复用候选请求：`by=user` 只发一次；另一次是分组排行 `by=group`。
    expect(urls.filter((url) => by(url, 'user'))).toHaveLength(1)
    expect(urls.filter((url) => by(url, 'group'))).toHaveLength(1)
    // ★ 全员排行与候选取自**同一个**不带人员筛选的请求（少一轮聚合）；
    //   候选多了一层排版（键 / 展示名 / 分组），所以只比归属键。
    expect(dashboard.ranking.map((row) => row.key)).toEqual(
      dashboard.userOptions.map((option) => option.key),
    )
    urls.length = 0
    await dashboard.applyFilters({ ...dashboard.filters, users: ['selected'] })
    // 筛人后 `by=user` 变成两次（不带筛选的候选 + 带筛选的排行），
    // 分组排行仍是一次 —— 两个维度各自取数，互不吞掉对方的候选。
    expect(urls.filter((url) => by(url, 'user'))).toHaveLength(2)
    expect(urls.filter((url) => by(url, 'group'))).toHaveLength(1)
    expect(dashboard.ranking.map((row) => row.key)).toEqual(['selected'])
    expect(dashboard.userOptions.map((row) => row.key)).toEqual(['selected', 'other'])
  })
  test('后台刷新在前次查询未结束时不堆积请求', async () => {
    signIn()
    const first = deferred<Response>()
    let calls = 0
    respond((url) => {
      calls++
      return url.includes('overview') ? first.promise : json({ rows: [], points: [] })
    })
    const dashboard = useDashboardStore()
    const initial = dashboard.activate('overview')
    const before = calls
    await dashboard.load(true)
    expect(calls).toBe(before)
    first.resolve(json(overview))
    await initial
    expect(dashboard.overview?.totalTokens).toBe(101)
  })
  /**
   * ★ 四份纯目录**取一次就够**：后台轮询不取，改筛选 / 切区块 / 翻页也不取，
   * 只有首次和「刷新数据」按钮（`load(false, true)`）才取。
   *
   * 统计页每 5 秒轮询一次整页（`StatsLayout.vue` 的 `setInterval`），而分组 /
   * 人员名册 / 供应商 / 来源这四份目录**只在管理员改配置时才会变**。线上实测
   * （2026-10-07，2 天 20.7 万请求）：它们合计占 **37%**，每个平均 0.82–0.92 秒，
   * 而且每个请求都要在服务端重跑一遍版本闸门的固定开销 —— 却几乎总是同一份内容。
   *
   * ⚠️ 跳过 ≠ 清空：已取到的候选项必须原样留着。
   * ⚠️ 四份**全部成功**才算「取到过」：否则旧后端（404）或一次抖动会让下拉永久空着。
   */
  test('★ 四份纯目录只取一次：后台轮询与改筛选都不重取，「刷新数据」才强制重取', async () => {
    signIn('admin')
    const urls: URL[] = []
    respond((raw) => {
      const url = new URL(raw, 'http://test')
      urls.push(url)
      if (url.pathname.endsWith('overview')) return json(overview)
      if (url.pathname.endsWith('/api/v1/stats/groups'))
        return json({ groups: [{ group_id: 'g-dev', name: '研发组', status: 'active', member_count: 1 }] })
      if (url.pathname.endsWith('/api/v1/stats/members'))
        return json({ members: [{ member_id: '00000000-0000-4000-8000-00000000000a', name: '张三', status: 'active', group_ids: ['g-dev'] }] })
      if (url.pathname.endsWith('/api/v1/stats/providers')) return json({ providers: ['dashscope'], aliases: ['未来网关'] })
      if (url.pathname.endsWith('/api/v1/stats/sources')) return json({ sources: ['dsh'] })
      return json({ rows: [], points: [] })
    })
    const catalogs = (list: URL[]): URL[] =>
      list.filter((url) => /\/(groups|members|providers|sources)$/.test(url.pathname))
    const dashboard = useDashboardStore()
    await dashboard.activate('overview')
    // 前台首帧：四份目录各一次（此时它们还是空的，必须取）
    expect(catalogs(urls)).toHaveLength(4)
    expect(dashboard.groupOptions.map((row) => row.group_id)).toEqual(['g-dev'])
    expect(dashboard.providerOptions).toEqual(['dashscope'])
    urls.length = 0
    // 后台轮询：一个目录都不发；数字（overview / series）照旧取。
    await dashboard.load(true)
    expect(catalogs(urls)).toHaveLength(0)
    expect(urls.some((url) => url.pathname.endsWith('overview'))).toBe(true)
    expect(urls.some((url) => url.pathname.endsWith('series'))).toBe(true)
    urls.length = 0
    // 改筛选 / 翻页走的是同一个前台 `load()`：目录已经取到过，不重取。
    await dashboard.applyFilters({ ...dashboard.filters, period: 'today' })
    await dashboard.setPage(1)
    expect(catalogs(urls)).toHaveLength(0)
    // 跳过 ≠ 清空：已取到的候选原样留着（名册经 `userOptions` 暴露给页面）。
    expect(dashboard.groupOptions.map((row) => row.group_id)).toEqual(['g-dev'])
    expect(dashboard.userOptions.map((row) => row.key)).toEqual([
      '00000000-0000-4000-8000-00000000000a',
    ])
    expect(dashboard.providerOptions).toEqual(['dashscope'])
    // ★ 归一化规则里的名字与数据派生的候选**同一条响应**带回（都是目录，
    //   同样只取一次），到这里也必须原样留着。
    expect(dashboard.providerAliasOptions).toEqual(['未来网关'])
    expect(dashboard.sourceOptions).toEqual(['dsh'])
    urls.length = 0
    // 「刷新数据」按钮：显式要求重新拉目录。
    await dashboard.load(false, true)
    expect(catalogs(urls)).toHaveLength(4)
  })
  test('看板刷新同步更新打开的人员详情并保留服务端数值', async () => {
    signIn()
    let totalTokens = 101
    respond((url) => url.includes('overview')
      ? json({ ...overview, totalTokens })
      : json({ rows: [], points: [] }))
    const dashboard = useDashboardStore()
    await dashboard.activate('overview')
    await dashboard.openUser('selected')
    expect(dashboard.detail?.overview?.totalTokens).toBe(101)
    totalTokens = 303
    await dashboard.load(true)
    expect(dashboard.overview?.totalTokens).toBe(303)
    expect(dashboard.detail?.overview?.totalTokens).toBe(303)
    expect(dashboard.detailLoading).toBe(false)
  })
  test('详情后台刷新保留旧数据、不重叠，关闭后拒绝迟到响应', async () => {
    signIn()
    respond((url) => url.includes('overview') ? json(overview) : json({ rows: [], points: [] }))
    const dashboard = useDashboardStore()
    await dashboard.activate('overview')
    await dashboard.openUser('selected')
    const waiting = deferred<Response>()
    const started = deferred<void>()
    let detailCalls = 0
    respond((raw) => {
      const url = new URL(raw, 'http://test')
      if (url.searchParams.has('member_id')) {
        detailCalls++
        if (url.pathname.endsWith('overview')) {
          started.resolve()
          return waiting.promise
        }
      }
      return url.pathname.endsWith('overview') ? json(overview) : json({ rows: [], points: [] })
    })
    const pending = dashboard.load(true)
    await started.promise
    expect(dashboard.detail?.overview?.totalTokens).toBe(101)
    expect(dashboard.detailLoading).toBe(false)
    await dashboard.load(true)
    expect(detailCalls).toBe(3)
    dashboard.closeUser()
    waiting.resolve(json({ ...overview, totalTokens: 404 }))
    await pending
    expect(dashboard.detail).toBeNull()
    expect(dashboard.detailLoading).toBe(false)
  })
  test('人员详情复用分析页的完整等值维度，来源按展示名而不是原始枚举值呈现', () => {
    expect(BREAKDOWN_TABS.map((tab) => tab.value)).toEqual([
      'provider-model',
      'model',
      'provider',
      'source',
      'project',
    ])
    expect(breakdownColumnLabel('source')).toBe('来源')
    expect(breakdownColumnLabel('project')).toBe('维度')
    const sourceRow = { key: 'codex' } as BreakdownRow
    expect(breakdownRowLabelOf('source')?.(sourceRow)).toBe('Codex')
    expect(breakdownRowLabelOf('project')).toBeUndefined()
  })
  test('人员详情的分布维度可切换，只重取分布并沿用当前详情筛选与页面已选维度', async () => {
    signIn('admin')
    const requests: URL[] = []
    const rowOf = (key: string) => ({
      key,
      totalTokens: 7,
      inputTokens: 2,
      outputTokens: 1,
      cacheReadTokens: 3,
      cacheWriteTokens: 1,
      calls: 1,
      cacheHitRate: 0.6,
    })
    respond((raw) => {
      const url = new URL(raw, 'http://test')
      requests.push(url)
      if (url.pathname.endsWith('/overview')) return json(overview)
      if (url.pathname.endsWith('/series')) return json({ bucket: 'day', points: [] })
      if (url.pathname.endsWith('/breakdown'))
        return json({ by: url.searchParams.get('by'), rows: [rowOf(`${url.searchParams.get('by')}:row`)] })
      return json({ rows: [] })
    })
    const dashboard = useDashboardStore()
    await dashboard.activate('overview')
    await dashboard.applyFilters({
      ...dashboard.filters,
      period: 'last30d',
      providers: ['dashscope'],
      sources: ['codex'],
      model: 'qwen',
    })
    requests.length = 0
    await dashboard.openUser('member-a')
    expect(dashboard.detail?.breakdownBy).toBe('provider-model')
    expect(dashboard.detail?.breakdown.map((row) => row.key)).toEqual(['provider-model:row'])
    const breakdownRequests = (): URL[] =>
      requests.filter((url) => url.pathname.endsWith('/breakdown'))
    expect(breakdownRequests()).toHaveLength(1)
    expect(breakdownRequests()[0]?.searchParams.get('by')).toBe('provider-model')
    expect(breakdownRequests()[0]?.searchParams.get('member_id')).toBe('member-a')
    expect(breakdownRequests()[0]?.searchParams.get('provider')).toBe('dashscope')
    expect(breakdownRequests()[0]?.searchParams.get('source')).toBe('codex')
    expect(breakdownRequests()[0]?.searchParams.get('model')).toBe('qwen')
    expect(breakdownRequests()[0]?.searchParams.get('period')).toBe('last30d')
    const before = requests.length
    await dashboard.setDetailBreakdown('project')
    // 切换页签只发一条分布请求：概览与趋势不受维度切换影响。
    expect(requests.length - before).toBe(1)
    expect(requests.at(-1)?.searchParams.get('by')).toBe('project')
    expect(requests.at(-1)?.searchParams.get('member_id')).toBe('member-a')
    expect(requests.at(-1)?.searchParams.get('provider')).toBe('dashscope')
    expect(dashboard.detail?.breakdownBy).toBe('project')
    expect(dashboard.detail?.breakdown.map((row) => row.key)).toEqual(['project:row'])
    expect(dashboard.detail?.overview?.totalTokens).toBe(overview.totalTokens)
    await dashboard.setDetailBreakdown('source')
    expect(dashboard.detail?.breakdownBy).toBe('source')
    expect(requests.at(-1)?.searchParams.get('by')).toBe('source')
    expect(dashboard.detail?.breakdown.map((row) => row.key)).toEqual(['source:row'])
    // 后台刷新沿用使用者刚刚选中的页签，不能把人悄悄弹回「厂商 / 模型」。
    await dashboard.openUser('member-a', true)
    expect(requests.at(-1)?.pathname.endsWith('/breakdown')).toBe(true)
    expect(requests.at(-1)?.searchParams.get('by')).toBe('source')
    expect(dashboard.detail?.breakdownBy).toBe('source')
    expect(dashboard.detail?.breakdown.map((row) => row.key)).toEqual(['source:row'])
  })
  test('人员详情连点分布页签只接受最后一次响应，关闭后拒绝迟到的分布结果', async () => {
    signIn()
    const waiting = new Map<string, ReturnType<typeof deferred<Response>>>()
    respond((raw) => {
      const url = new URL(raw, 'http://test')
      if (url.pathname.endsWith('/overview')) return json(overview)
      if (url.pathname.endsWith('/series')) return json({ bucket: 'day', points: [] })
      if (url.pathname.endsWith('/breakdown')) {
        const by = url.searchParams.get('by') ?? ''
        if (by === 'provider-model')
          return json({ by, rows: [{ key: 'default', totalTokens: 1 }] })
        const pending = deferred<Response>()
        waiting.set(by, pending)
        return pending.promise
      }
      return json({ rows: [] })
    })
    const dashboard = useDashboardStore()
    await dashboard.openUser('member-a')
    const source = dashboard.setDetailBreakdown('source')
    expect(dashboard.detailBreakdownLoading).toBe(true)
    expect(dashboard.detail?.breakdown).toEqual([])
    const project = dashboard.setDetailBreakdown('project')
    waiting.get('project')!.resolve(
      json({ by: 'project', rows: [{ key: 'project-fresh', totalTokens: 2 }] }),
    )
    await project
    expect(dashboard.detailBreakdownLoading).toBe(false)
    expect(dashboard.detail?.breakdown.map((row) => row.key)).toEqual(['project-fresh'])
    waiting.get('source')!.resolve(
      json({ by: 'source', rows: [{ key: 'source-stale', totalTokens: 3 }] }),
    )
    await source
    expect(dashboard.detail?.breakdownBy).toBe('project')
    expect(dashboard.detail?.breakdown.map((row) => row.key)).toEqual(['project-fresh'])
    expect(dashboard.detailBreakdownLoading).toBe(false)
    const model = dashboard.setDetailBreakdown('model')
    dashboard.closeUser()
    expect(dashboard.detail).toBeNull()
    expect(dashboard.detailBreakdownLoading).toBe(false)
    waiting.get('model')!.resolve(
      json({ by: 'model', rows: [{ key: 'model-stale', totalTokens: 4 }] }),
    )
    await model
    expect(dashboard.detail).toBeNull()
    expect(dashboard.detailBreakdownLoading).toBe(false)
  })
  test('候选不含人员筛选；分页只取当前页面所需接口', async () => {
    signIn('admin')
    const urls: URL[] = []
    respond((raw) => {
      const url = new URL(raw, 'http://test')
      urls.push(url)
      if (url.pathname.endsWith('overview')) return json(overview)
      if (url.pathname.endsWith('records')) return json({ rows: [], total: 45 })
      if (url.pathname.endsWith('/api/v1/stats/members')) return json({ members: [] })
      return json({ rows: [{ key: '00000000-0000-4000-8000-000000000003', label: '张三' }, { key: '00000000-0000-4000-8000-000000000004', label: '李四' }] })
    })
    const dashboard = useDashboardStore()
    await dashboard.activate('records')
    await dashboard.applyFilters({ ...dashboard.filters, users: ['00000000-0000-4000-8000-000000000003'] })
    await dashboard.setPage(2)
    // 按「最后一条匹配的请求」取，而不是按下标切片：请求条数会随接口增减变化，
    // 下标切片的断言会在无关改动里悄悄指向另一个请求。
    const lastOf = (match: (url: URL) => boolean): URL | undefined =>
      urls.filter(match).at(-1)
    const breakdown = lastOf((u) => u.pathname.endsWith('breakdown'))
    const records = lastOf((u) => u.pathname.endsWith('records'))
    expect(breakdown?.searchParams.has('member_id')).toBe(false)
    // ★ 分组 / 人员 / 供应商 / 来源候选必须始终是完整集合：带上筛选就会让下拉在选中后塌缩成一项。
    //   ⚠️ 条数从 12 变成 4（2026-10-07）：四份目录只在**首帧**取一次，改筛选 / 翻页
    //   复用同一份 —— 它们只在管理员改配置时才变，而每次交互重取一遍等于白付
    //   四倍的服务端闸门（线上实测这四类占全部请求 37%）。
    const candidates = urls.filter(
      (u) =>
        u.pathname.endsWith('/api/v1/stats/groups') ||
        u.pathname.endsWith('/api/v1/stats/members') ||
        u.pathname.endsWith('/api/v1/stats/providers') ||
        u.pathname.endsWith('/api/v1/stats/sources'),
    )
    expect(candidates).toHaveLength(4)
    expect(candidates.every((u) => u.searchParams.size === 0)).toBe(true)
    expect(records?.searchParams.get('member_id')).toBe(
      '00000000-0000-4000-8000-000000000003',
    )
    expect(
      // 候选目录是唯一**完全不带查询参数**的请求：它们只回答「有哪些分组、
      // 名册上有谁、库里有哪几个供应商 / 来源」，一旦带上筛选就会自锁定，
      // 所以排除在「都带 identity_view」之外。
      urls
        .filter(
          (u) =>
            !u.pathname.endsWith('/api/v1/stats/groups') &&
            !u.pathname.endsWith('/api/v1/stats/members') &&
            !u.pathname.endsWith('/api/v1/stats/providers') &&
            !u.pathname.endsWith('/api/v1/stats/sources'),
        )
        .every((u) => u.searchParams.get('identity_view') === 'member'),
    ).toBe(true)
    expect(urls.every((u) => !u.searchParams.has('user'))).toBe(true)
    expect(records?.searchParams.get('offset')).toBe('20')
    expect(urls.some((u) => /series|diagnostics|admin/.test(u.pathname))).toBe(
      false,
    )
    expect(dashboard.userOptions.map((row) => row.key)).toEqual([
      '00000000-0000-4000-8000-000000000003',
      '00000000-0000-4000-8000-000000000004',
    ])
  })
  /**
   * ★ 分组 → 人员的联动：选中分组后只列该分组的成员，并**同时**清掉分组外的人选。
   *
   * 服务端按 AND 叠加两个维度，留下一个不在所选分组里的人，查询必然是 0，
   * 而页面上只看到一片空数字 —— 看不出是筛选条件在打架。
   */
  test('人员下拉随分组收窄，分组外的人选一并清掉', async () => {
    signIn('admin')
    const inGroup = '00000000-0000-4000-8000-00000000000a'
    const outGroup = '00000000-0000-4000-8000-00000000000b'
    respond((raw) => {
      const url = new URL(raw, 'http://test')
      if (url.pathname.endsWith('overview')) return json(overview)
      if (url.pathname.endsWith('/api/v1/stats/groups'))
        return json({ groups: [{ group_id: 'g-dev', name: '研发组', status: 'active', member_count: 1 }] })
      if (url.pathname.endsWith('/api/v1/stats/members'))
        return json({ members: [
          { member_id: inGroup, name: '张三', status: 'active', group_ids: ['g-dev'] },
          { member_id: outGroup, name: '李四', status: 'active', group_ids: ['g-ops'] },
        ] })
      return json({ rows: [], points: [] })
    })
    const dashboard = useDashboardStore()
    await dashboard.activate('overview')
    // 未选分组 = 全部人员（李四这个窗口里一条用量都没有，照样在名册里）。
    expect(dashboard.userOptions.map((option) => option.key)).toEqual([inGroup, outGroup])
    await dashboard.applyFilters({
      ...dashboard.filters,
      groups: ['g-dev'],
      users: [inGroup, outGroup],
    })
    expect(dashboard.userOptions.map((option) => option.key)).toEqual([inGroup])
    expect(dashboard.filters.users).toEqual([inGroup])
    // 展示名用分组 ID 翻名字（服务端只回 ID），与排行里的拼法一致。
    expect(dashboard.userOptions[0]?.label).toBe('张三 · 研发组 · 00000000')
  })

  test('助手显式人员与分组冲突时保持条件和毫秒窗口，仍遵循本人范围', async () => {
    signIn('admin')
    const memberId = '00000000-0000-4000-8000-00000000000b'
    const groupId = '00000000-0000-4000-8000-00000000000c'
    const urls: URL[] = []
    respond((raw) => {
      const url = new URL(raw, 'http://test')
      urls.push(url)
      if (url.pathname.endsWith('overview')) return json({ ...overview, totalTokens: url.searchParams.has('member_id') ? 0 : 101 })
      if (url.pathname.endsWith('/api/v1/stats/members')) return json({ members: [
        { member_id: memberId, name: '组外人员', status: 'active', group_ids: ['other-group'] },
      ] })
      return json({ rows: [], points: [], groups: [] })
    })
    const dashboard = useDashboardStore()
    await dashboard.activate('overview')
    urls.length = 0
    const filters = assistantDashboardFilters({ member_id: memberId, group_id: groupId, from: '1790800000123', to: '1790800000456' })!
    await dashboard.activate('records', filters)
    expect(dashboard.filters.users).toEqual([memberId])
    expect(dashboard.overview?.totalTokens).toBe(0)
    const request = urls.find(url => url.pathname.endsWith('overview'))!
    expect(request.searchParams.getAll('member_id')).toEqual([memberId])
    expect(request.searchParams.getAll('group_id')).toEqual([groupId])
    expect(request.searchParams.get('from')).toBe('1790800000123')
    expect(request.searchParams.get('to')).toBe('1790800000456')
    signIn()
    urls.length = 0
    await dashboard.activate('records', filters)
    expect(dashboard.filters.users).toEqual([])
    expect(urls.every(url => !url.searchParams.has('member_id'))).toBe(true)
  })

  /**
   * ★ 只看自己的身份**不带人员筛选**。
   *
   * 服务端对非管理员一律把范围收窄成本人（`stats-route.ts` 的 `applyDataScope()`），
   * 所以留在筛选里的「别人」只会在下一轮查询里变成 403。人员下拉本来就不画，
   * 这里是第二道：从别处（旧状态 / 残留）塞进来的键同样清掉。
   */
  test('★ 只看自己的身份不会把人员筛选带进查询', async () => {
    signIn()
    const urls: URL[] = []
    respond((raw) => {
      const url = new URL(raw, 'http://test')
      urls.push(url)
      if (url.pathname.endsWith('overview')) return json(overview)
      if (url.pathname.endsWith('/api/v1/stats/members')) return json({ members: [] })
      return json({ rows: [], points: [] })
    })
    const dashboard = useDashboardStore()
    await dashboard.activate('overview')
    urls.length = 0
    await dashboard.applyFilters({
      ...dashboard.filters,
      users: ['00000000-0000-4000-8000-000000000003'],
    })
    expect(dashboard.filters.users).toEqual([])
    // 一个 `member_id` 都不许发出去（点名自己也不行 —— 页面根本不知道要发谁）
    expect(urls.length).toBeGreaterThan(0)
    expect(urls.every((url) => !url.searchParams.has('member_id'))).toBe(true)
  })

  /**
   * ★ 人员名册是**候选来源**，不是数字来源。
   *
   * 旧版服务端还没有这个接口，不能为它把整个看板变成错误提示 ——
   * 回落行为就是以前的样子（下拉只列用量里出现过的人）。
   */
  test('人员名册失败不拖垮看板，回落成用量候选', async () => {
    signIn()
    respond((raw) => {
      const url = new URL(raw, 'http://test')
      if (url.pathname.endsWith('/api/v1/stats/members')) return json({ reason: '未找到' }, 404)
      if (url.pathname.endsWith('overview')) return json(overview)
      if (url.pathname.endsWith('/api/v1/stats/groups')) return json({ groups: [] })
      return json({ rows: [{ key: 'selected' }], points: [] })
    })
    const dashboard = useDashboardStore()
    await dashboard.activate('overview')
    expect(dashboard.overview?.totalTokens).toBe(101)
    expect(dashboard.error).toBeNull()
    expect(dashboard.userOptions.map((option) => option.key)).toEqual(['selected'])
  })

  /** ★ 401 与数据无关，必须让会话过期 —— 否则页面会一直转圈。 */
  test('人员名册 401 仍然让会话过期', async () => {
    signIn()
    respond((raw) => {
      const url = new URL(raw, 'http://test')
      if (url.pathname.endsWith('/api/v1/stats/members')) return json({ reason: '失效' }, 401)
      if (url.pathname.endsWith('overview')) return json(overview)
      if (url.pathname.endsWith('/api/v1/stats/groups')) return json({ groups: [] })
      return json({ rows: [], points: [] })
    })
    await useDashboardStore().activate('overview')
    expect(useSessionStore().signedIn).toBe(false)
  })

  test('旧查询晚到不会覆盖新时间范围', async () => {
    signIn()
    const old = deferred<Response>()
    respond((url) => {
      if (url.includes('overview') && url.includes('last7d')) return old.promise
      if (url.includes('overview'))
        return json({ ...overview, totalTokens: 202 })
      return json({ rows: [], points: [] })
    })
    const dashboard = useDashboardStore()
    const pending = dashboard.activate('overview')
    await dashboard.applyFilters({ ...dashboard.filters, period: 'today' })
    old.resolve(json(overview))
    await pending
    expect(dashboard.overview?.totalTokens).toBe(202)
  })
  test('退出时清空数据并拒绝迟到响应', async () => {
    signIn()
    const old = deferred<Response>()
    respond((url) =>
      url.includes('overview') ? old.promise : json({ rows: [], points: [] }),
    )
    const dashboard = useDashboardStore()
    const pending = dashboard.activate('overview')
    useSessionStore().expire()
    old.resolve(json(overview))
    await pending
    expect(dashboard.overview).toBeNull()
    expect(dashboard.userOptions).toEqual([])
    expect(dashboard.loading).toBe(false)
  })
  test('401 清理会话，503 保留会话并明确报错', async () => {
    signIn()
    respond(() => json({ reason: '未配置凭证' }, 503))
    const dashboard = useDashboardStore()
    await dashboard.activate('overview')
    expect(useSessionStore().signedIn).toBe(true)
    expect(dashboard.error).toContain('服务端暂未就绪')
    respond(() => json({ reason: '失效' }, 401))
    await dashboard.load()
    expect(useSessionStore().signedIn).toBe(false)
  })
  test('自定义范围不混传 period，结束时间包含整分钟', () => {
    const result = buildFilter({
      period: 'custom',
      customFrom: '2026-09-20T10:00',
      customTo: '2026-09-20T11:00',
      providers: [],
      sources: [],
      model: '',
      users: [],
    })
    expect(result.filter.period).toBeUndefined()
    expect(result.filter.to).toBe(
      new Date('2026-09-20T11:00').getTime() + 59_999,
    )
    expect(
      buildFilter({
        period: 'custom',
        customFrom: '',
        customTo: '',
        providers: [],
        sources: [],
        model: '',
        users: [],
      }).error,
    ).not.toBeNull()
  })

  /**
   * ★ 供应商是多选 OR，且**每个值各发一个 `provider` 参数**。
   *
   * 逗号分隔的写法在服务端也认，但一个值里带逗号时两种写法含义不同，
   * 而页面没有理由替使用者决定那件事（见 `api/portal.ts` 的注释）。
   */
  test('供应商多选逐值发参、去重去空，且不改动子串语义', async () => {
    signIn('admin')
    const urls: URL[] = []
    respond((raw) => {
      const url = new URL(raw, 'http://test')
      urls.push(url)
      if (url.pathname.endsWith('/api/v1/stats/providers'))
        return json({ providers: ['dashscope', 'bailian-tpp'] })
      if (url.pathname.endsWith('overview')) return json(overview)
      return json({ rows: [], points: [], members: [], groups: [] })
    })
    const dashboard = useDashboardStore()
    await dashboard.activate('overview')
    // 目录就是候选（此时还没有任何手输的名字）
    expect(dashboard.providerOptions).toEqual(['dashscope', 'bailian-tpp'])
    expect(dashboard.providerChoices.map((option) => option.value)).toEqual([
      'dashscope',
      'bailian-tpp',
    ])
    urls.length = 0
    await dashboard.applyFilters({
      ...dashboard.filters,
      providers: ['dashscope', 'openai', '  dashscope  ', ''],
    })
    const filtered = urls.filter((url) => url.searchParams.has('provider'))
    expect(filtered.length).toBeGreaterThan(0)
    for (const url of filtered)
      expect(url.searchParams.getAll('provider')).toEqual(['dashscope', 'openai'])
    // 值原样发出（服务端是子串匹配，页面不做任何翻译）
    expect(filtered[0]?.searchParams.get('provider')).toBe('dashscope')
    // ★ 候选目录**改动筛选时不再重取**（2026-10-07）：它在首帧已经取过一份
    //   **不带任何筛选**的完整集合，下拉因此不会自锁定 —— 复用它既保持语义，
    //   又省掉每个请求都要付一遍的服务端闸门。要强制重取只有「刷新数据」按钮。
    const catalogs = urls.filter((url) =>
      url.pathname.endsWith('/api/v1/stats/providers'),
    )
    expect(catalogs).toHaveLength(0)
    // `openai` 库里没有 → 记成本机自定义项（只影响候选，不写库）
    expect(dashboard.customProviders).toEqual(['openai'])
    expect(dashboard.providerChoices.map((option) => option.value)).toEqual([
      'dashscope',
      'bailian-tpp',
      'openai',
    ])
  })

  /**
   * ★ 手输出来的名字记进**本机**目录（不写库），并给出清除出口。
   *
   * 供应商名是用量行上的事实：往上报库里插一个「供应商」会得到一个永远
   * 查不出数据、也没有地方能删掉的幽灵选项（见 `utils/providerCatalog.ts`）。
   */
  test('★ 手输的供应商名记在本机目录里，可清除，且不发任何写请求', async () => {
    signIn('admin')
    const calls: string[] = []
    respond((raw, init) => {
      const url = new URL(raw, 'http://test')
      calls.push(`${init?.method ?? 'GET'} ${url.pathname}`)
      if (url.pathname.endsWith('/api/v1/stats/providers'))
        return json({ providers: ['dashscope'] })
      if (url.pathname.endsWith('overview')) return json(overview)
      return json({ rows: [], points: [], members: [], groups: [] })
    })
    const dashboard = useDashboardStore()
    await dashboard.activate('overview')
    await dashboard.applyFilters({
      ...dashboard.filters,
      providers: ['dashscope', 'my-gateway'],
    })
    // 目录里有的不重复记；只有手输的那个进自定义列表
    expect(dashboard.customProviders).toEqual(['my-gateway'])
    expect(dashboard.providerChoices).toEqual([
      { value: 'dashscope', label: 'dashscope', source: 'data' },
      { value: 'my-gateway', label: 'my-gateway', source: 'custom' },
    ])
    // 🚨 记忆不落库：整轮一个写请求都没有
    expect(calls.every((call) => call.startsWith('GET '))).toBe(true)
    // 清除只影响候选，**不影响已选中的筛选值**（那个照旧生效）
    dashboard.clearCustomProviders()
    expect(dashboard.customProviders).toEqual([])
    expect(dashboard.filters.providers).toEqual(['dashscope', 'my-gateway'])
    expect(dashboard.providerChoices.map((option) => option.value)).toEqual([
      'dashscope',
    ])
  })

  /**
   * ★ 归一化规则里配的名字**也进候选**（`aliases`），哪怕数据里一条都没有。
   *
   * 只从 `usage_event.provider` 取候选时，一条规则配好了、对应原值还没上报时，
   * 那个规范化名字在下拉里**根本不存在** —— 而它正是使用者在 `/providers` 页
   * 配出来、想在看板上筛的那个名字。它可能与数据派生的那一档同名（那时以
   * 数据派生为准，只出现一次），也可能完全没有用量（选中即如实的 0 行）。
   */
  test('★ 归一化规则里的名字进候选并单独一组；选中它不算「手输」', async () => {
    signIn('admin')
    respond((raw) => {
      const url = new URL(raw, 'http://test')
      if (url.pathname.endsWith('/api/v1/stats/providers'))
        return json({ providers: ['dashscope', 'bailian-tpp'], aliases: ['bailian-tpp', '未来网关'] })
      if (url.pathname.endsWith('overview')) return json(overview)
      return json({ rows: [], points: [], members: [], groups: [] })
    })
    const dashboard = useDashboardStore()
    await dashboard.activate('overview')
    expect(dashboard.providerAliasOptions).toEqual(['bailian-tpp', '未来网关'])
    // `bailian-tpp` 在三档里出现两次（数据 + 规则）：只留数据派生那一项。
    expect(dashboard.providerChoices).toEqual([
      { value: 'dashscope', label: 'dashscope', source: 'data' },
      { value: 'bailian-tpp', label: 'bailian-tpp', source: 'data' },
      { value: '未来网关', label: '未来网关', source: 'alias' },
    ])
    // ★ 选中一个**规则里配好的**名字不该被记成「手输」（否则本机记忆里
    //   会多出一条永远用不上的自定义项，而「清除自定义」也清不掉它）。
    await dashboard.applyFilters({ ...dashboard.filters, providers: ['未来网关'] })
    expect(dashboard.customProviders).toEqual([])
    expect(dashboard.providerChoices.map((option) => option.value)).toEqual([
      'dashscope',
      'bailian-tpp',
      '未来网关',
    ])
  })

  /** 供应商目录失败不拖垮看板（回落成「现敲现用」），但 401 仍要让会话过期。 */
  test('供应商目录失败不拖垮看板，401 仍然让会话过期', async () => {
    signIn()
    respond((raw) => {
      const url = new URL(raw, 'http://test')
      if (url.pathname.endsWith('/api/v1/stats/providers'))
        return json({ reason: '未找到' }, 404)
      if (url.pathname.endsWith('overview')) return json(overview)
      if (url.pathname.endsWith('/api/v1/stats/members')) return json({ members: [] })
      if (url.pathname.endsWith('/api/v1/stats/groups')) return json({ groups: [] })
      return json({ rows: [], points: [] })
    })
    const dashboard = useDashboardStore()
    await dashboard.activate('overview')
    expect(dashboard.overview?.totalTokens).toBe(101)
    expect(dashboard.error).toBeNull()
    expect(dashboard.providerChoices).toEqual([])
    respond((raw) => {
      const url = new URL(raw, 'http://test')
      if (url.pathname.endsWith('/api/v1/stats/providers'))
        return json({ reason: '失效' }, 401)
      if (url.pathname.endsWith('overview')) return json(overview)
      return json({ rows: [], points: [], members: [], groups: [] })
    })
    await dashboard.load()
    expect(useSessionStore().signedIn).toBe(false)
  })
  test('下拉选中即筛：具名周期随时可查，自定义区间要等起止填齐', () => {
    // 时间范围 / 人员是离散选择，选中即应用，不再依赖「查询」按钮。
    for (const period of ['today', 'last7d', 'month']) {
      expect(periodReadyForQuery(period, '', '')).toBe(true)
      expect(periodReadyForQuery(period, '2026-09-20T10:00', '')).toBe(true)
    }
    // 切到自定义区间的瞬间两个输入框必然为空：此刻查询只会报「请选择开始与结束时间」。
    expect(periodReadyForQuery('custom', '', '')).toBe(false)
    expect(periodReadyForQuery('custom', '2026-09-20T10:00', '')).toBe(false)
    expect(periodReadyForQuery('custom', '', '2026-09-20T11:00')).toBe(false)
    expect(
      periodReadyForQuery('custom', '2026-09-20T10:00', '2026-09-20T11:00'),
    ).toBe(true)
  })
})

describe('人员管理状态', () => {
  function directoryResponse(url: string): Response {
    if (url.endsWith('/members')) return json({ members: [] })
    if (url.endsWith('/roles')) return json({ roles: [] })
    if (url.endsWith('/groups')) return json({ groups: [] })
    return json({ kind: 'sqlite', available: true })
  }
  test('三个管理页各自请求所需目录，刷新沿用当前页，清理后回到人员页', async () => {
    signIn('admin')
    const calls: string[] = []
    respond((url) => { calls.push(url); return directoryResponse(url) })
    const admin = useMembersStore()
    // 人员页一轮要读四份目录：人员、角色、分组、数据库状态（分组走 /api/v1/groups）。
    const memberRequests = ['/api/v1/admin/members', '/api/v1/admin/roles', '/api/v1/groups', '/api/v1/admin/storage']
    await admin.load()
    expect(calls).toEqual(memberRequests)
    calls.length = 0
    await admin.load('roles')
    expect(calls).toEqual(['/api/v1/admin/members', '/api/v1/admin/roles'])
    calls.length = 0
    await admin.load()
    expect(calls).toEqual(['/api/v1/admin/members', '/api/v1/admin/roles'])
    calls.length = 0
    await admin.load('groups')
    expect(calls).toEqual(['/api/v1/groups'])
    calls.length = 0
    admin.clear()
    await admin.load()
    expect(calls).toEqual(memberRequests)
  })
  test('目录只读权限不会额外请求无权访问的人员、角色、分组或数据库状态', async () => {
    const scenarios = [
      { section: 'members', permission: 'members:read', urls: ['/api/v1/admin/members', '/api/v1/admin/storage'] },
      { section: 'roles', permission: 'roles:read', urls: ['/api/v1/admin/roles'] },
      { section: 'groups', permission: 'groups:read', urls: ['/api/v1/groups'] },
    ] as const
    for (const scenario of scenarios) {
      signIn('admin')
      useSessionStore().identity!.permissions = [scenario.permission]
      const calls: string[] = []
      respond((url) => { calls.push(url); return directoryResponse(url) })
      await useMembersStore().load(scenario.section)
      expect(calls).toEqual([...scenario.urls])
      expect(useMembersStore().error).toBeNull()
    }
  })
  test('目录变更成功只刷新当前角色页或分组页', async () => {
    signIn('admin')
    const calls: string[] = []
    respond((url, init) => {
      calls.push(`${init?.method} ${url}`)
      return init?.method === 'POST' ? json({ ok: true }) : directoryResponse(url)
    })
    const admin = useMembersStore()
    await admin.load('roles')
    calls.length = 0
    await admin.mutate(() => updateRoles({ member_id: 'person', expected_version: 1, role_ids: ['member'] }), 'person')
    expect(calls).toEqual(['POST /api/v1/admin/members/roles', 'GET /api/v1/admin/members', 'GET /api/v1/admin/roles'])
    await admin.load('groups')
    calls.length = 0
    await admin.mutate(() => createGroup('研发组'), 'new-group')
    expect(calls).toEqual(['POST /api/v1/admin/groups', 'GET /api/v1/groups'])
  })
  /**
   * ★ 人员与分组是多对多，`group_ids` 是**全量替换**语义。
   *
   * 这条断言钉住的是「请求体里给的就是最终的完整集合」：页面把多选框的
   * 当前值整份提交，而不是发一个「新增了谁 / 移除了谁」的增量 ——
   * 增量语义下两个人同时改同一个人会各自成功、结果却谁也没想到。
   */
  test('人员分组归属按全量替换提交，请求体给出完整集合', async () => {
    signIn('admin')
    const bodies: Array<Record<string, unknown>> = []
    respond((url, init) => {
      if (init?.method === 'POST') {
        bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
        return json({ ok: true })
      }
      return directoryResponse(url)
    })
    const admin = useMembersStore()
    const groupIds = ['00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000b2']
    await admin.mutate(() => updateMember({
      member_id: '00000000-0000-4000-8000-000000000001', expected_version: 3, group_ids: groupIds,
    }), 'person')
    // 两个分组一起提交（多对多），且是整份替换：空数组代表「移出全部分组」。
    expect(bodies[0]?.group_ids).toEqual(groupIds)
    bodies.length = 0
    await admin.mutate(() => updateMember({
      member_id: '00000000-0000-4000-8000-000000000001', expected_version: 4, group_ids: [],
    }), 'person')
    expect(bodies[0]?.group_ids).toEqual([])
  })
  test('切换管理页后旧人员查询不能覆盖新页数据', async () => {
    signIn('admin')
    const old = deferred<Response>()
    let memberReads = 0
    respond((url) => {
      if (url.endsWith('/members')) {
        memberReads++
        return memberReads === 1 ? old.promise : json({ members: [{ member_id: 'fresh', name: '当前成员' }] })
      }
      return directoryResponse(url)
    })
    const admin = useMembersStore()
    const pending = admin.load('members')
    await admin.load('roles')
    old.resolve(json({ members: [{ member_id: 'old', name: '旧成员' }] }))
    await pending
    expect(admin.members.map((member) => member.member_id)).toEqual(['fresh'])
    expect(admin.storage).toBeNull()
    expect(admin.loading).toBe(false)
  })
  test('普通成员不会请求人员列表', async () => {
    signIn()
    let calls = 0
    respond(() => {
      ++calls
      return json({})
    })
    await useMembersStore().load()
    expect(calls).toBe(0)
  })
  test('退出后迟到的名单不能回填', async () => {
    signIn('admin')
    const old = deferred<Response>()
    respond((url) => url.endsWith('/members') ? old.promise : json({ roles: [], groups: [] }))
    const admin = useMembersStore()
    const pending = admin.load()
    useSessionStore().expire()
    old.resolve(
      json({ members: [{ member_id: 'old', name: '旧成员' }] }),
    )
    await pending
    expect(admin.members).toEqual([])
    expect(admin.storage).toBeNull()
    expect(admin.issuedSecret).toBeNull()
  })
  test('业务失败不得展示发放成功，403 单独处理', async () => {
    signIn('admin')
    const admin = useMembersStore()
    respond(() => json({ ok: false, reason: '最后一个管理入口不可停用' }))
    expect(await admin.mutate(() => issueMember({ name: '张三', role_ids: ['00000000-0000-4000-8000-000000000002'] }), 'new-member')).toBeNull()
    expect(admin.error).toBe('最后一个管理入口不可停用')
    expect(admin.issuedSecret).toBeNull()
    respond(() => json({ reason: '没有权限' }, 403))
    await admin.load()
    expect(admin.forbidden).toContain('没有权限')
    expect(useSessionStore().signedIn).toBe(true)
    // 单个操作被拒不等于整个管理员角色已丢失；页面不能替服务端猜角色。
    expect(useSessionStore().isAdmin).toBe(true)
  })
  test('并发目录查询中途过期，成功返回的名单也不能在退出后回填', async () => {
    signIn('admin')
    respond((url) => url.endsWith('/roles') ? json({ reason: '会话已过期' }, 401)
      : url.endsWith('/members') ? json({ members: [{ member_id: 'old', name: '旧会话成员' }] })
      : url.endsWith('/groups') ? json({ groups: [{ group_id: 'old', name: '旧分组' }] })
      : json({ kind: 'mysql', available: true }))
    const admin = useMembersStore()
    await admin.load()
    expect(useSessionStore().signedIn).toBe(false)
    expect(admin.members).toEqual([])
    expect(admin.groups).toEqual([])
    expect(admin.roles).toEqual([])
    expect(admin.storage).toBeNull()
  })
})
