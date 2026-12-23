/**
 * 真实执行 Vue + Pinia + Router + Element Plus 组件树。
 * 验证登录门禁、角色路由、业务页面、空态与诊断文案；图表另由 verify-charts 验证。
 */
import { createServer } from 'vite'
import { createSSRApp, h, type Component, type Slot } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { createPinia, disposePinia } from 'pinia'
import { createMemoryHistory } from 'vue-router'
import { ID_INJECTION_KEY, ZINDEX_INJECTION_KEY } from 'element-plus'
import type { BreakdownRow, DiagnosticsResponse, OverviewResponse } from '@ai-token-report/shared'
const server = await createServer({
  root: process.cwd(),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
  optimizeDeps: { noDiscovery: true },
})
const failures: string[] = []
/**
 * ★ 收集 Vue 的「组件没解析出来」告警：**漏 import 必须在这里现形**。
 *
 * 看板与本地页都**没有** `app.use(ElementPlus)`、也没有 unplugin 自动导入 ——
 * 每个 SFC 必须显式 import 自己用到的 `ElXxx`。漏一个的症状是运行时
 * `Failed to resolve component: el-xxx`，Vue 把标签当自定义元素原样画出去
 * （下拉 / 表格整块失效）。而它**不一定抛错**：只有当那个组件的子组件要求注入时
 * （例如 `el-option` 找不到 `el-select`）才会炸；`el-tag` 这种没有注入依赖的
 * 漏掉之后页面看着一切正常，只有那个控件不动 —— 于是一路走到发布流水线。
 * 2026-10-04 实测：v12 顺手删掉了 `ProvidersView.vue` import 里的 `ElSelect`
 * （模板里还留着 5 处 `<el-select>`），本该由这条断言拦下。
 */
const unresolved = new Set<string>()
const originalWarn = console.warn
console.warn = (...args: unknown[]) => {
  const text = args.filter((arg): arg is string => typeof arg === 'string').join(' ')
  const match = /Failed to resolve component: ([\w-]+)/.exec(text)
  if (match) unresolved.add(match[1]!)
  originalWarn(...args)
}
function check(label: string, condition: boolean): void {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}`)
  if (!condition) failures.push(label)
}
const pinia = createPinia()
try {
  const { useSessionStore } = await server.ssrLoadModule(
    '/src/stores/session.ts',
  )
  const { useDashboardStore } = await server.ssrLoadModule(
    '/src/stores/dashboard.ts',
  )
  const { useMembersStore } = await server.ssrLoadModule(
    '/src/stores/members.ts',
  )
  const { createPortalRouter, loginDestination } = await server.ssrLoadModule(
    '/src/router/index.ts',
  )
  // SSR 组件库必须注入独立 ID 与层级计数器，避免每个控件产生服务端渲染警告。
  const session = useSessionStore(pinia)
  session.initialized = true
  const router = createPortalRouter(pinia, createMemoryHistory())
  function createRenderApp(component: Component) {
    return createSSRApp(component)
      .use(pinia)
      .use(router)
      .provide(ID_INJECTION_KEY, { prefix: 100, current: 0 })
      .provide(ZINDEX_INJECTION_KEY, { current: 0 })
  }
  async function render(path: string): Promise<string> {
    const { default: component } = await server.ssrLoadModule(path)
    return renderToString(createRenderApp(component))
  }
  await router.push('/records')
  check('未登录访问明细回到登录页', router.currentRoute.value.name === 'login')
  check(
    '保留登录后的回跳页面',
    router.currentRoute.value.query.redirect === '/records',
  )
  check('拒绝外部回跳地址', loginDestination('//example.com') === '/overview')
  const { default: App } = await server.ssrLoadModule('/src/App.vue')
  const loginHtml = await renderToString(createRenderApp(App))
  check('登录页标题', loginHtml.includes('登录管理后台'))
  check('管理员开通提示', loginHtml.includes('管理员开通'))
  check('用户名字段', loginHtml.includes('autocomplete="username"'))
  check(
    '验证码输入和刷新按钮',
    loginHtml.includes('刷新验证码') && loginHtml.includes('name="captcha"'),
  )
  check('凭证使用密码框', loginHtml.includes('type="password"'))
  check('未登录无统计页面', !loginHtml.includes('人员排行'))
  check('未登录无人员数据', !loginHtml.includes('人员列表'))

  const managementPages = [
    { path: '/members', name: 'members', title: '人员管理' },
    { path: '/appkeys', name: 'appkeys', title: 'appKey 管理' },
    { path: '/roles', name: 'roles', title: '角色管理' },
    { path: '/groups', name: 'groups', title: '分组管理' },
    // ⚠️ 标题按**当前源码**写：这一页已从「供应商归一化」改名为「供应商模型归一化」
    //   （v12 起 `provider_alias` 也承载模型规则），改回旧标题会让这条断言假失败。
    { path: '/providers', name: 'providers', title: '供应商模型归一化' },
    // ★ v11 项目归一化：与供应商归一化是**两件独立的事**，权限也各管各的
    //   （能改供应商口径的人不必能改项目口径）—— 所以这里必须单列一项。
    { path: '/projects', name: 'projects', title: '项目归一化' },
    { path: '/pricing', name: 'pricing', title: '模型单价' },
  ]
  for (const page of managementPages) {
    await router.push(page.path)
    check(`未登录访问${page.title}保留登录回跳`,
      router.currentRoute.value.name === 'login' &&
      router.currentRoute.value.query.redirect === page.path)
    check(`${page.title}允许登录后回跳`, loginDestination(page.path) === page.path)
  }
  check('角色管理回跳保留本站查询参数', loginDestination('/roles?from=login') === '/roles?from=login')

  // 目录查询权限不等于管理入口权限，尤其普通成员自带的分组只读权限。
  const permissionCases = [
    { label: '缺省权限成员', permissions: [], allowed: [] },
    { label: '分组只读成员', permissions: ['groups:read'], allowed: [] },
    // appKey 管理页的主体是凭证列表（含凭证提示与权限范围），读权限按
    // `tokens:manage` 走；人员页与它互不附带，两页各自独立可进。
    { label: '人员查看者', permissions: ['members:read'], allowed: ['members'] },
    { label: '凭证管理者', permissions: ['tokens:manage'], allowed: ['appkeys'] },
    { label: '角色查看者', permissions: ['roles:read'], allowed: ['roles'] },
    { label: '分组管理者', permissions: ['groups:read', 'groups:manage'], allowed: ['groups'] },
    // ★ 归一化改的是「按供应商看用量」的口径，与分组管理**不共用**权限：
    //   能管分组的人不该顺带获得改全平台供应商口径的能力。
    { label: '供应商只读者', permissions: ['providers:read'], allowed: ['providers'] },
    // ★ 项目归一化同样独立：`projects:read` 不给 `providers:read`，反之亦然。
    { label: '项目只读者', permissions: ['projects:read'], allowed: ['projects'] },
    // ★ 单价决定**每一笔费用怎么算**，是配置而不是「看一眼的数字」：
    //   读也要求 `pricing:manage`，所以「能看供应商口径」与「能看/改计价」互不附带。
    { label: '单价管理者', permissions: ['pricing:manage'], allowed: ['pricing'] },
  ]
  for (const entry of permissionCases) {
    session.identity = { name: '测试成员', username: 'member', role: 'member', permissions: entry.permissions }
    session.generation++
    for (const page of managementPages) {
      await router.push(page.path)
      const allowed = entry.allowed.includes(page.name)
      check(`${entry.label}${allowed ? '可进入' : '无法进入'}${page.title}`,
        router.currentRoute.value.name === (allowed ? page.name : 'overview'))
    }
    const layoutHtml = await render('/src/layouts/PortalLayout.vue')
    const navigationHtml = layoutHtml.match(/<aside\b[\s\S]*?<\/aside>/)?.[0] ?? ''
    check(`${entry.label}管理导航遵循各自权限`, !!navigationHtml && managementPages.every((page) =>
      navigationHtml.includes(page.title) === entry.allowed.includes(page.name)))
  }
  session.identity = { member_id: '00000000-0000-4000-8000-000000000001', name: '测试管理员', username: 'admin', role: 'admin', permissions: ['members:read', 'members:manage', 'groups:read', 'groups:manage', 'roles:read', 'roles:assign', 'tokens:manage', 'providers:read', 'providers:manage', 'projects:read', 'projects:manage', 'cost:read', 'pricing:manage'] }
  session.generation++
  for (const page of managementPages) {
    await router.push(page.path)
    check(`管理员可进入${page.title}`, router.currentRoute.value.name === page.name)
    check(`${page.title}使用独立页面标题`, router.currentRoute.value.meta.title === page.title)
  }
  await router.push('/members')
  const layoutHtml = await render('/src/layouts/PortalLayout.vue')
  const navigationHtml = layoutHtml.match(/<aside\b[\s\S]*?<\/aside>/)?.[0] ?? ''
  check('管理导航依次为人员、appKey、角色、分组、供应商、项目、单价七个独立入口',
    navigationHtml.indexOf('人员管理') >= 0 &&
    navigationHtml.indexOf('人员管理') < navigationHtml.indexOf('appKey 管理') &&
    navigationHtml.indexOf('appKey 管理') < navigationHtml.indexOf('角色管理') &&
    navigationHtml.indexOf('角色管理') < navigationHtml.indexOf('分组管理') &&
    navigationHtml.indexOf('分组管理') < navigationHtml.indexOf('供应商模型归一化') &&
    navigationHtml.indexOf('供应商模型归一化') < navigationHtml.indexOf('项目归一化') &&
    navigationHtml.indexOf('项目归一化') < navigationHtml.indexOf('模型单价'))
  // ★ 采集诊断**排在最后一位**：它是运维自查页，不是日常看数的一环。
  //   钉住位置是因为「挪到明细后面」与「挪到管理页前面」在页面上都只是排序，
  //   而这个顺序是产品约定 —— 一旦被随手重排，没人会发现。
  check('采集诊断排在侧栏最后一位（用量/分析/明细之后，全部管理页之后）',
    navigationHtml.includes('采集诊断') &&
    navigationHtml.indexOf('用量总览') < navigationHtml.indexOf('采集诊断') &&
    navigationHtml.indexOf('用量分析') < navigationHtml.indexOf('采集诊断') &&
    navigationHtml.indexOf('调用明细') < navigationHtml.indexOf('采集诊断') &&
    navigationHtml.indexOf('模型单价') < navigationHtml.indexOf('采集诊断'))
  // ★ 它是**唯一**一个所有身份都看得见的统计页（不需要任何管理权限），
  //   所以必须出现在「没有任何权限」的成员导航里 —— 钉住这一点才能防止
  //   将来有人顺手给它加上一道 requiredPermission。
  {
    session.identity = { name: '测试成员', username: 'member', role: 'member', permissions: [] }
    session.generation++
    const bareLayout = await render('/src/layouts/PortalLayout.vue')
    const bareNav = bareLayout.match(/<aside\b[\s\S]*?<\/aside>/)?.[0] ?? ''
    check('无任何权限时采集诊断仍可见（它是统计页，不受管理权限门禁）',
      bareNav.includes('采集诊断') &&
      bareNav.indexOf('调用明细') < bareNav.indexOf('采集诊断'))
    session.identity = { member_id: '00000000-0000-4000-8000-000000000001', name: '测试管理员', username: 'admin', role: 'admin', permissions: ['members:read', 'members:manage', 'groups:read', 'groups:manage', 'roles:read', 'roles:assign', 'tokens:manage', 'providers:read', 'providers:manage', 'projects:read', 'projects:manage', 'cost:read', 'pricing:manage'] }
    session.generation++
  }

  const dashboard = useDashboardStore(pinia)
  // ⚠️ 留一份**没有 `cost`** 的花生（fixture）：下面验金额时要临时挂上 `cost`
  //   再渲染一次，验完必须恢复 —— 否则后面那条「统计页不出现 ¥」的断言会被
  //   自己造的数据打成失败，而失败原因看起来像「页面泄漏了金额」。
  const overviewFixture: OverviewResponse = {
    range: { from: null, to: null, label: '最近 7 天（自然日）' },
    totalTokens: 1500,
    inputTokens: 15,
    outputTokens: 2,
    cacheReadTokens: 1483,
    cacheWriteTokens: 0,
    calls: 3,
    sessions: 1,
    cacheHitRate: 0.99,
    avgTokensPerCall: 500,
    unattributedRate: 0.333,
  }
  dashboard.overview = overviewFixture
  dashboard.series = { bucket: 'day', points: [] }
  const diagnosticsBase: DiagnosticsResponse = {
    totalEvents: 5,
    unattributedEvents: 1,
    unattributedRate: 0.2,
    identityViolations: 0,
    // 两个人员组、两个历史身份组，另有一条未归属；接口不提供实际成员人数。
    distinctUsers: 4,
    earliestTs: null,
    latestTs: null,
    lastIngestAt: null,
    // ── v14 追加 ──
    totalTokens: 21_756,
    sessions: 3,
    cacheHitRate: 0.943,
    avgTokensPerCall: 4351.2,
    spanMs: 6 * 86_400_000,
    eventsPerSession: 5 / 3,
    sources: [
      {
        source: 'dsh', calls: 4, totalTokens: 20_000, sessions: 2,
        earliestEventTs: 1_757_000_000_000, latestEventTs: 1_757_500_000_000,
        silentForMs: 60_000,
      },
      {
        // ★ 静默档：间隔超过 24 小时 → 状态行与 tag 都要能看见它。
        source: 'codex', calls: 1, totalTokens: 1_756, sessions: 1,
        earliestEventTs: 1_756_000_000_000, latestEventTs: 1_756_000_000_000,
        silentForMs: 3 * 86_400_000,
      },
    ],
    reporters: [
      {
        key: 'u-zhang', label: '张三', attributionStatus: 'member', calls: 2,
        totalTokens: 12_000, groupNames: ['研发'], latestEventTs: 1_757_500_000_000,
        silentForMs: 60_000,
      },
      {
        key: 'legacy:aHR0cHM', label: '历史人员：李四（待确认）', attributionStatus: 'legacy',
        calls: 1, totalTokens: 5_000, groupNames: [], latestEventTs: 1_757_400_000_000,
        silentForMs: 3 * 86_400_000,
      },
      {
        key: 'unknown', label: '未归属', attributionStatus: 'unattributed', calls: 1,
        totalTokens: 1_756, groupNames: [], latestEventTs: 1_756_000_000_000,
        silentForMs: 3 * 86_400_000,
      },
    ],
  }
  dashboard.diagnostics = diagnosticsBase
  const dashboardHtml = await render('/src/views/DashboardView.vue')
  for (const label of [
    '计费总量',
    '缓存命中率',
    '调用次数',
    '会话数',
    '平均每次调用',
    '用量趋势',
    '人员排行',
    '分组排行',
  ])
    check(`总览含 ${label}`, dashboardHtml.includes(label))
  check('总览直接展示接口总量', dashboardHtml.includes('1,500'))
  // 未署名占比指标卡已按产品要求从总览移除（无论是否适用都不渲染）。
  check('总览不再渲染未署名占比指标卡', dashboardHtml.includes('未署名占比') === false)
  dashboard.overview = { ...overviewFixture, unattributedRateApplicable: false }
  const scopedOverviewHtml = await render('/src/views/DashboardView.vue')
  check('总览：不适用范围内同样不渲染未署名占比指标卡',
    scopedOverviewHtml.includes('未署名占比') === false &&
    scopedOverviewHtml.includes('计费总量'))
  dashboard.overview = overviewFixture
  // ★ 趋势图上的两个开关必须真的渲染出来：没有它们，使用者只能看到一条合计线，
  //   而「按用户 / 按模型」这件事在页面上根本无从表达。
  for (const label of ['合计', '按用户', '按模型', 'Token 用量'])
    check(`总览趋势含开关：${label}`, dashboardHtml.includes(label))
  check('总览：没有 cost 字段（无 cost:read）时金额开关不出现',
    dashboardHtml.includes('费用（估算）') === false)
  // ★ 多对多的口径说明必须**真的渲染出来**：它是「各分组之和 > 总量」这一定义
  //   在页面上唯一的解释，少一句就会被当成 bug 去查。
  check('分组排行附多对多口径说明',
    dashboardHtml.includes('一名成员可属于多个分组') &&
    dashboardHtml.includes('同一笔用量会同时计入其所属的每个分组') &&
    dashboardHtml.includes('各分组之和可能大于总量') &&
    dashboardHtml.includes('未分组的成员不计入任何分组行'))
  const modelRow: BreakdownRow = {
    key: 'qa-model-plugin', totalTokens: 14690, inputTokens: 1300,
    outputTokens: 260, cacheReadTokens: 13000, cacheWriteTokens: 130,
    calls: 1, cacheHitRate: 0.91,
  }
  dashboard.breakdown = { by: 'model', rows: [modelRow] }
  const analysisHtml = await render('/src/views/AnalysisView.vue')
  for (const label of [
    '趋势分析',
    '调用次数',
    '用量分布',
    '厂商 / 模型',
    '项目',
  ])
    check(`分析页含 ${label}`, analysisHtml.includes(label))
  // ★ 金额指标同样按「服务端有没有下发 `cost`」出现/消失，三种状态分别钉住。
  check('分析页：趋势点没有金额（无 cost:read）时不出现费用指标',
    analysisHtml.includes('费用（估算）') === false)
  // 分层维度开关在分析页同样必须在（折线图的多条线由它决定）
  for (const label of ['合计', '按用户', '按模型'])
    check(`分析页趋势含分层开关：${label}`, analysisHtml.includes(label))
  /**
   * ★ 展开之后必须能选「保留多少层」。
   *
   * 服务端默认只下发用量前 8 名 + 一项「其余 N 人」，而**「其余」里那几个人
   * 恰恰是使用者在筛选栏里看得到、却在图上找不到的** —— 少了这个开关，
   * 页面就无从表达「我要看每一个人」。
   * ⚠️ 只在展开时出现：合计模式下服务端连分层都不算，它在那个位置不解释任何东西。
   */
  dashboard.stackBy = 'user'
  dashboard.series = {
    bucket: 'day',
    points: [],
    stack: {
      by: 'user',
      mergedCount: 2,
      items: [
        { key: 'u-zhang', label: '张三', values: [100, 200], calls: [1, 2] },
        {
          key: '__other__',
          label: '其余 2 人',
          merged: true,
          values: [0, 0],
          calls: [0, 0],
        },
      ],
    },
  }
  const depthHtml = await render('/src/views/AnalysisView.vue')
  for (const label of ['前 8 名', '前 20 名', '全部'])
    check(`分析页展开后含层数开关：${label}`, depthHtml.includes(label))
  // 本机没记过 → 默认「全部」（SSR 里没有 localStorage）；此时服务端若仍然折掉了
  // 尾巴（对面是旧版本 / 层数超过上限），标题里那句说明必须如实写出来。
  check(
    '分析页：要了「全部」却仍被截断时说明「其余 2 人合并显示」',
    depthHtml.includes('其余 2 人合并显示'),
  )
  dashboard.stackBy = 'none'
  dashboard.series = { bucket: 'day', points: [] }
  const collapsedHtml = await render('/src/views/AnalysisView.vue')
  check(
    '分析页：合计模式下不出现层数开关（分层都没算，这个开关不解释任何东西）',
    collapsedHtml.includes('前 20 名') === false,
  )
  const costPoints = [
    {
      bucket: '2026-09-20',
      totalTokens: 100,
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 85,
      calls: 1,
      cacheHitRate: 0.89,
      cost: {
        costs: [{ currency: 'CNY', amountMicro: 1_200 }],
        pricedTokens: 100,
        unpricedTokens: 0,
        totalTokens: 100,
        pricedRate: 1,
        unpricedRate: 0,
        pricing: { pricingSource: 'db' as const, pricingSyncedAt: null },
      },
    },
    {
      bucket: '2026-09-21',
      totalTokens: 200,
      inputTokens: 20,
      outputTokens: 10,
      cacheReadTokens: 170,
      calls: 2,
      cacheHitRate: 0.89,
      cost: {
        costs: [{ currency: 'CNY', amountMicro: 5_000 }],
        pricedTokens: 200,
        unpricedTokens: 0,
        totalTokens: 200,
        pricedRate: 1,
        unpricedRate: 0,
        pricing: { pricingSource: 'db' as const, pricingSyncedAt: null },
      },
    },
  ]
  dashboard.series = { bucket: 'day', points: costPoints }
  const costAnalysisHtml = await render('/src/views/AnalysisView.vue')
  check('分析页：趋势点带金额时出现「费用（估算）」指标（按币种画，不相加）',
    costAnalysisHtml.includes('费用（估算）'))
  // 多币种：指标出现但**禁用**，并明确说明为什么不叠加。
  dashboard.series = {
    bucket: 'day',
    points: [
      costPoints[0]!,
      {
        ...costPoints[1]!,
        cost: {
          ...costPoints[1]!.cost,
          costs: [{ currency: 'USD', amountMicro: 500 }],
        },
      },
    ],
  }
  const mixedAnalysisHtml = await render('/src/views/AnalysisView.vue')
  check('分析页：多币种时金额指标禁用并说明原因（绝不挑一个币种偷偷画）',
    mixedAnalysisHtml.includes('2 种币种') &&
    mixedAnalysisHtml.includes('CNY / USD') &&
    mixedAnalysisHtml.includes('绝不跨币种相加'))
  dashboard.series = { bucket: 'day', points: [] }
  // Element Plus 在 mounted 时注册表格列，普通 SSR 不输出数据单元格。
  // 先执行真实表格组件，再渲染收集到的真实列插槽，验证字段绑定与格式化。
  const { default: BreakdownTable } = await server.ssrLoadModule('/src/components/BreakdownTable.vue')
  const columns: Array<{ label: string; slot: Slot | undefined }> = []
  const tableApp = createRenderApp({ render: () => h(BreakdownTable, { rows: [modelRow] }) })
  tableApp.mixin({
    created() {
      if (this.$options.name === 'ElTableColumn')
        columns.push({ label: String(this.$props.label), slot: this.$slots.default })
    },
  })
  await renderToString(tableApp)
  const cells = new Map<string, string>()
  for (const column of columns) {
    const html = await renderToString(createSSRApp({
      render: () => h('td', column.slot?.({ row: modelRow })),
    }))
    cells.set(column.label, html)
  }
  check('分布表展示缓存写入及服务端非零值', cells.get('缓存写入') === '<td>130</td>')
  check('分布表原样展示总量与其余三项',
    cells.get('计费总量') === '<td><strong>14,690</strong></td>' &&
    cells.get('未缓存输入') === '<td>1,300</td>' &&
    cells.get('输出') === '<td>260</td>' &&
    cells.get('缓存读') === '<td>13,000</td>')
  // ── 分布表的搜索 + 分页（v12）─────────────────────────────────────────
  /**
   * ★ 这一屏的行数随维度走（`厂商 / 模型` 在 90 天窗口下能到几百行），
   *   所以表头下方有搜索框、右下角有页码条。
   *
   * ⚠️ 行内容断言不到（`el-table` 的单元格在 SSR 下不渲染），这里钉的是**工具条**：
   *   「先匹配后分页」「越界夹回」「装得下一屏时不出现」由
   *   `test/breakdown-view.test.ts` 的纯逻辑钉住。
   * ⚠️ 占位语按**整个属性**匹配（`placeholder="搜索维度"`），不拿裸子串：
   *   SSR 会把模板注释原样输出，而注释里也会出现「搜索」这类字样 ——
   *   裸子串会在「搜索框其实没渲染」时依然通过。
   * ⚠️ 条数按导出的常量生成而不是写死 10（同 appKey 那条断言）。
   */
  const { BREAKDOWN_PAGE_SIZE } = await server.ssrLoadModule('/src/utils/breakdownView.ts')
  check('分析页：一屏装得下时不画分布表的搜索框（它在那时解释不了任何事情）',
    !analysisHtml.includes('placeholder="搜索维度"'))
  dashboard.breakdown = {
    by: 'provider-model',
    rows: Array.from({ length: BREAKDOWN_PAGE_SIZE + 1 }, (_, index) => ({
      ...modelRow,
      key: `m-${String(index + 1).padStart(2, '0')}`,
    })),
  }
  const pagedBreakdownHtml = await render('/src/views/AnalysisView.vue')
  check('★ 分析页：超过一页时分布表出现搜索框、行数与页码条',
    pagedBreakdownHtml.includes('placeholder="搜索维度"') &&
    pagedBreakdownHtml.includes(`共 ${BREAKDOWN_PAGE_SIZE + 1} 行`) &&
    pagedBreakdownHtml.includes('第 1 / 2 页') &&
    pagedBreakdownHtml.includes(`每页 ${BREAKDOWN_PAGE_SIZE} 行`))
  // ★ 总览的「分组排行」是同一个组件（分组个数同样会长到几十上百），一起生效。
  dashboard.groupRanking = Array.from({ length: BREAKDOWN_PAGE_SIZE + 1 }, (_, index) => ({
    ...modelRow,
    key: `g-${String(index + 1).padStart(2, '0')}`,
  }))
  const pagedGroupHtml = await render('/src/views/DashboardView.vue')
  check('★ 总览：分组排行同样带搜索框与页码条（同一个组件，不需要调用方各自打开）',
    pagedGroupHtml.includes('placeholder="搜索分组"') &&
    pagedGroupHtml.includes('第 1 / 2 页'))
  // 清回原状：后面还有断言在看同一份 store（尤其是「统计页不出现 ¥」那条）。
  dashboard.groupRanking = []
  dashboard.breakdown = { by: 'model', rows: [modelRow] }
  // ── 金额（v7）─────────────────────────────────────────────────────────
  // ★ 三种「没有数」在页面上必须长得不一样，这一组用例逐个钉住：
  //   ① 没有 `cost:read`（字段整个缺席）→ 卡片与列都不出现（由下面的 `allHtml` 断言兜住）；
  //   ② 有权限、这段用量没配价 → **「未计价」**，不是 `¥0`；
  //   ③ 有权限、配了价 → 货币符号 + 金额，并附上单价来源。
  const costCell = async (row: BreakdownRow): Promise<string | undefined> => {
    const collected: Array<{ label: string; slot: Slot | undefined }> = []
    const app = createRenderApp({ render: () => h(BreakdownTable, { rows: [row] }) })
    app.mixin({
      created() {
        if (this.$options.name === 'ElTableColumn')
          collected.push({ label: String(this.$props.label), slot: this.$slots.default })
      },
    })
    await renderToString(app)
    const column = collected.find((entry) => entry.label === '费用（估算）')
    if (!column) return undefined
    return await renderToString(createSSRApp({
      render: () => h('td', column.slot?.({ row })),
    }))
  }
  const pricedRow: BreakdownRow = {
    ...modelRow,
    cost: {
      costs: [{ currency: 'CNY', amountMicro: 1_234_567, tokens: 14_690 }],
      pricedTokens: 14_690,
      unpricedTokens: 0,
      totalTokens: 14_690,
      pricedRate: 1,
      unpricedRate: 0,
      pricing: { pricingSource: 'db', pricingSyncedAt: null },
    },
  }
  const pricedCell = await costCell(pricedRow)
  check('分布表：服务端给出金额时才出现费用列，且直接展示服务端算好的金额',
    pricedCell?.includes('¥1.23') === true)
  // ② 没配价：金额是空的，但**必须**说「未计价」，而且带上比例。
  const unpricedCell = await costCell({
    ...modelRow,
    cost: {
      costs: [],
      pricedTokens: 0,
      unpricedTokens: 14_690,
      totalTokens: 14_690,
      pricedRate: 0,
      unpricedRate: 1,
      pricing: { pricingSource: 'db', pricingSyncedAt: null },
    },
  })
  check('分布表：未配价显示「未计价 100.0%」而不是 ¥0',
    unpricedCell?.includes('未计价') === true &&
    unpricedCell?.includes('100.0%') === true &&
    unpricedCell?.includes('¥') === false)
  // ① 字段缺席：整列不出现（不是显示一列空值或 0）。
  check('分布表：没有 cost 字段时费用列整列不出现',
    (await costCell(modelRow)) === undefined)
  // 概览卡片同款三态：金额 + 未计价提示 + 单价来源。
  dashboard.overview = {
    ...overviewFixture,
    cost: {
      ...pricedRow.cost!,
      unpricedTokens: 1_483,
      unpricedRate: 0.9886,
      pricedTokens: 17,
      unpricedTargets: ['dashscope/unpriced-model'],
    },
  }
  const costDashboardHtml = await render('/src/views/DashboardView.vue')
  check('总览：有金额时出现费用卡片，金额、未计价比例与单价来源同时可见',
    costDashboardHtml.includes('费用（估算）') &&
    costDashboardHtml.includes('¥1.23') &&
    costDashboardHtml.includes('未计价 98.9%') &&
    costDashboardHtml.includes('按服务端数据库中的单价现算') &&
    costDashboardHtml.includes('dashscope/unpriced-model'))
  dashboard.overview = overviewFixture
  check('总览：没有 cost 字段（无 cost:read）时费用卡片不出现',
    (await render('/src/views/DashboardView.vue')).includes('费用（估算）') === false)
  const recordsHtml = await render('/src/views/RecordsView.vue')
  check(
    '明细页及分页说明',
    recordsHtml.includes('用量明细') && recordsHtml.includes('20'),
  )
  const diagnosticsHtml = await render('/src/views/DiagnosticsView.vue')
  check('诊断将人员与历史身份合计展示为4组', diagnosticsHtml.includes('署名键组数') && /4\s*<small>组<\/small>/.test(diagnosticsHtml))
  // ⚠️ 卡片名**刻意不叫**「分组数」：「分组」在产品里只有一个含义（人员分组实体）。
  //   这里数的是署名键（人员 + 待确认历史身份）的组数，与分组个数无关 ——
  //   同名会让人拿它去对分组管理页，再把正确的数字当成数据 bug 排查。
  check('诊断说明署名键组数不等于实际人数且排除未归属',
    diagnosticsHtml.includes('不等同实际成员人数') &&
    diagnosticsHtml.includes('未归属记录不计入署名键组数') &&
    !diagnosticsHtml.includes('归属分组数') && !diagnosticsHtml.includes('不计入分组数') &&
    !diagnosticsHtml.includes('已署名人数'))
  for (const label of [
    '未署名事件',
    '数据时间边界',
    '结构性恒为 0',
    '并非一次扫描检查结果',
  ])
    check(`诊断页含 ${label}`, diagnosticsHtml.includes(label))
  // 页面上不再堆说明文字，结论收敛成一行状态：有未归属时必须是可核查的
  // 警告态，没有时才是常态 —— 两个分支都要钉住，否则「红变绿」静默失效。
  check('诊断有未归属时状态行转为警告',
    diagnosticsHtml.includes('存在 1 条未归属记录') &&
    diagnosticsHtml.includes('is-warning') && diagnosticsHtml.includes('需核查'))
  // ⚠️ 未归属优先时**没有**「查看是哪个来源」入口：状态行说的是未归属，
  //   把静默来源的入口挂在这句话旁边，等于让使用者点开一个与上一句无关的名单。
  check('未归属优先时状态行不出现来源点名入口',
    diagnosticsHtml.includes('查看是哪个来源') === false &&
    diagnosticsHtml.includes('查看是哪些来源') === false)
  const unattributedDiagnostics = dashboard.diagnostics
  dashboard.diagnostics = { ...unattributedDiagnostics, unattributedEvents: 0, unattributedRate: 0 }
  const cleanDiagnosticsHtml = await render('/src/views/DiagnosticsView.vue')
  check('诊断无未归属时状态行不再报未归属',
    cleanDiagnosticsHtml.includes('存在 1 条未归属记录') === false)
  // ⚠️ 清掉未归属之后**仍然是警告态**：这份 fixture 里有两个静默来源
  //   （codex 与一位待确认历史身份都超过 24 小时），状态行必须改说掉线，
  //   而不是笼统地回到「一切正常」。
  check('未归属清零后仍按静默来源给出可执行的结论',
    cleanDiagnosticsHtml.includes('is-warning') &&
    cleanDiagnosticsHtml.includes('采集来源已超过 24 小时没有新数据'))
  // ★ 状态行只说「1 个采集来源」，使用者下一步问的恰恰是「哪一个」——
  //   所以告警态必须给出一个点名的入口，而不是让人自己去来源表里翻。
  //   ⚠️ 名单本身（哪个来源、静默多久）由 `test/diagnostics-model.test.ts` 钉住：
  //     展开态默认是收起的，SSR 里不会有点名清单 —— 这是刻意的默认值。
  check('静默来源状态行给出「查看是哪个来源」入口',
    cleanDiagnosticsHtml.includes('查看是哪个来源'))
  check('点名明细默认收起（要先点按钮才展开）',
    cleanDiagnosticsHtml.includes('静默明细') === false)
  // ★ 只有未归属与静默都清掉时才是常态绿 —— 这一条钉住「红变绿」的全部条件。
  dashboard.diagnostics = {
    ...unattributedDiagnostics,
    unattributedEvents: 0,
    unattributedRate: 0,
    sources: unattributedDiagnostics!.sources.map((row) => ({ ...row, silentForMs: 60_000 })),
    reporters: unattributedDiagnostics!.reporters.map((row) => ({ ...row, silentForMs: 60_000 })),
  }
  const healthyDiagnosticsHtml = await render('/src/views/DiagnosticsView.vue')
  check('未归属与静默都清零时状态行恢复常态',
    healthyDiagnosticsHtml.includes('当前范围内未发现未归属记录，采集链路新鲜') &&
    healthyDiagnosticsHtml.includes('is-ok') && !healthyDiagnosticsHtml.includes('is-warning'))
  // ⚠️ 常态绿时**入口整块消失**：没有可点名的对象，留一个按钮只会让人以为
  //   「还有东西没看」。
  check('全部新鲜时状态行不出现点名入口',
    healthyDiagnosticsHtml.includes('查看是哪个来源') === false &&
    healthyDiagnosticsHtml.includes('查看是哪些来源') === false &&
    healthyDiagnosticsHtml.includes('静默明细') === false)
  dashboard.diagnostics = unattributedDiagnostics
  // ★ 同一 applicability：已限定到已署名身份时，诊断页不渲染两张未署名卡片，
  //   常态结论也不能宣称「未发现未归属记录」—— 那只是筛选条件的结构性结果。
  dashboard.diagnostics = {
    ...unattributedDiagnostics,
    unattributedEvents: 0,
    unattributedRate: 0,
    unattributedRateApplicable: false,
    sources: unattributedDiagnostics!.sources.map((row) => ({ ...row, silentForMs: 60_000 })),
    reporters: unattributedDiagnostics!.reporters.map((row) => ({ ...row, silentForMs: 60_000 })),
  }
  const scopedDiagnosticsHtml = await render('/src/views/DiagnosticsView.vue')
  check('诊断：不适用时未署名两张卡消失，结论不宣称未发现未归属记录',
    scopedDiagnosticsHtml.includes('>未署名占比<') === false &&
    scopedDiagnosticsHtml.includes('>未署名事件<') === false &&
    scopedDiagnosticsHtml.includes('未发现未归属记录') === false &&
    scopedDiagnosticsHtml.includes('未署名占比不适用'))
  dashboard.diagnostics = unattributedDiagnostics
  // ── v14：来源覆盖与署名覆盖 ──────────────────────────────────────
  // ⚠️ 分区标题用**分隔符精确匹配**，不能用 `includes('采集来源覆盖')`：
  //   模板里那段解释性注释本身含有这几个字，而 SSR（开发态）会把注释原样输出。
  //   子串匹配于是会在「这张表其实没渲染」时依然通过 —— 一条永远绿的断言
  //   比没有断言更糟。`<h2>…</h2>` 才是标题真正出现时的形态。
  const hasHeading = (html: string, text: string): boolean =>
    html.includes(`<h2>${text}</h2>`)
  // ⚠️ 来源行与署名行的**逐行内容**（哪个来源、哪个人的名字、分组名、
  //   「不补零」这件事）由 `test/diagnostics-model.test.ts` 断言：
  //   SSR 下 `el-table` 只输出空 `<tr>`（Element Plus 的表头与单元格由客户端渲染，
  //   理由与 `rolesModel.ts` 同款），在这里断言行内容会得到一条永远失败的断言。
  //   这里只钉**表头与文案** —— 它们是真的出现在返回 HTML 里的。
  for (const label of ['采集来源覆盖', '署名覆盖', '数据时间边界'])
    check(`诊断含分区 ${label}`, hasHeading(diagnosticsHtml, label))
  check('来源表说明「不补零」的判据（超过 24 小时无新数据才标静默）',
    diagnosticsHtml.includes('按上报来源（客户端）折叠') &&
    diagnosticsHtml.includes('超过 24 小时无新数据会标为静默'))
  check('署名表说明「待确认历史身份」与截断口径',
    diagnosticsHtml.includes('按调用条数降序取前 10 名') &&
    diagnosticsHtml.includes('尚未关联到成员'))
  // 新增的四张卡片 + 时间节奏：新服务端才出现。
  // ⚠️ 同样用**标签体**匹配：卡片名也出现在别处（本文件的注释），
  //   而卡片名本身在正文里是 `<span title="…">名称</span>` 这一个形态。
  for (const label of ['会话数', '计费总量', '缓存命中率', '每次调用均量', '数据跨度', '平均每会话事件'])
    check(`诊断含指标 ${label}`, diagnosticsHtml.includes(`>${label}<`))
  // ⚠️ 平均每次调用的措辞必须守住语义：它是「用量密度」，不是「效率」。
  //   这句在卡片的 `title` 属性里，只有卡片真的渲染了才会出现。
  check('每次调用均量说明它不代表效率',
    diagnosticsHtml.includes('衡量单次调用的用量密度，不代表效率'))
  // 命中率 0.943 → '94.3%'；口径由服务端算好后透传，页面只格式化。
  check('诊断直接展示服务端算好的缓存命中率', diagnosticsHtml.includes('94.3%'))
  // ★ 旧服务端兼容：新字段整个缺席时，那四张卡片必须**消失**而不是显示 0。
  const { totalTokens: _dropTotal, sessions: _dropSessions, cacheHitRate: _dropHit,
    avgTokensPerCall: _dropAvg, spanMs: _dropSpan, eventsPerSession: _dropEps,
    sources: _dropSources, reporters: _dropReporters, ...legacyDiagnostics } =
    diagnosticsBase as Partial<DiagnosticsResponse> as DiagnosticsResponse
  dashboard.diagnostics = legacyDiagnostics as DiagnosticsResponse
  const legacyHtml = await render('/src/views/DiagnosticsView.vue')
  check('旧服务端（无 v14 字段）时新增卡片与两张表整块消失，不显示 0 冒充',
    !legacyHtml.includes('每次调用均量') &&
    !hasHeading(legacyHtml, '采集来源覆盖') && !hasHeading(legacyHtml, '署名覆盖') &&
    // 老四张卡与时间边界照常在
    legacyHtml.includes('落库事件数') && legacyHtml.includes('署名键组数') &&
    legacyHtml.includes('未署名事件') && hasHeading(legacyHtml, '数据时间边界'))
  dashboard.diagnostics = diagnosticsBase
  const filterHtml = await render('/src/components/FilterBar.vue')
  check(
    '筛选表单使用组件库',
    filterHtml.includes('el-form') && filterHtml.includes('el-select'),
  )
  check(
    '筛选包含人员、分组与时间',
    filterHtml.includes('人员筛选') &&
      filterHtml.includes('分组筛选') &&
      filterHtml.includes('时间范围'),
  )
  /**
   * ★ 厂商是**多选 + 可搜索 + 可新建**的下拉，而不是一个自由输入框。
   *
   * ⚠️ 判据里**不能**出现候选项文本（`dashscope` 之类）：Element Plus 的下拉
   *   内容是 `<teleport>` 出去的，SSR 产物里只有一个空的 teleport ——
   *   拿选项文本当判据会得到一条永远失败（或永远通过）的断言。
   *   「候选 = 数据里的 ∪ 归一化规则里的 ∪ 使用者自建的」由
   *   `test/provider-catalog.test.ts` 与 `test/stores.test.ts` 的
   *   `providerChoices` 断言钉住（那里是纯数据，不经过 teleport）。
   *
   * 所以这里验的是**控件形状**与**说清自定义项存在哪里**：
   * 一个带 `role="combobox"` 的筛选控件（`el-select` 才有）+ 可新建的占位提示。
   * ★ 三档候选都塞进去再渲染一次：三组 `el-option-group` 的分支都要真的走过
   *   （只塞数据派生的那一档时，「归一化规则」与「自定义」两个分支从未被执行过）。
   */
  dashboard.providerOptions = ['dashscope', 'bailian-tpp']
  dashboard.providerAliasOptions = ['未来网关']
  dashboard.customProviders = ['my-gateway']
  const providerHtml = await render('/src/components/FilterBar.vue')
  check(
    '★ 厂商是多选下拉（combobox）并提示可以新建',
    providerHtml.includes('data-testid="provider-filter"') &&
      providerHtml.includes('aria-label="厂商筛选"') &&
      providerHtml.includes('role="combobox"') &&
      providerHtml.includes('全部厂商（可输入后回车新建）'),
  )
  check(
    '★ 自定义项说明它存在本机并提供清除入口',
    providerHtml.includes('不写入数据库') && providerHtml.includes('清除'),
  )
  // ⚠️ 三档都进过模板之后，候选必须仍是「数据 > 规则 > 自建」的合并结果
  //   （页面只渲染 `providerChoices`，它自己不做任何拼接）。
  check(
    '★ 三档候选合并后每项都带来源（数据 / 归一化规则 / 自定义）',
    JSON.stringify(dashboard.providerChoices.map((option) => [option.value, option.source])) ===
      JSON.stringify([
        ['dashscope', 'data'],
        ['bailian-tpp', 'data'],
        ['未来网关', 'alias'],
        ['my-gateway', 'custom'],
      ]),
  )
  // 清回原状：下面的断言看的仍是同一份 store。
  dashboard.providerOptions = []
  dashboard.providerAliasOptions = []
  dashboard.customProviders = []
  dashboard.filters = { ...dashboard.filters, period: 'custom' }
  const customHtml = await render('/src/components/FilterBar.vue')
  check(
    '自定义范围提供起止输入',
    customHtml.includes('开始时间') && customHtml.includes('结束时间'),
  )

  /**
   * 🚨 只看自己的身份**没有人员下拉**，也**不写任何数据范围提示**。
   *
   * 留一个筛不了任何东西的下拉，只会让人以为自己筛到了别人；而把
   * 「只看本人（不是管理员）」写在筛选栏里，等于占着一个筛不了控件的位置去讲
   * 一件与筛选无关的事 —— 使用者的身份不该由筛选栏来宣布。
   * 真正的收窄在服务端（`stats-route.ts` 的 `applyDataScope()`），页面这一层
   * 只是不再画一个假控件、也不解释它。其余筛选（分组 / 厂商 / 模型 / 时间）照旧。
   */
  const administrator = session.identity
  session.identity = {
    member_id: '00000000-0000-4000-8000-000000000002',
    name: '普通成员',
    username: 'member',
    role: 'member',
    permissions: ['stats:read', 'groups:read'],
  }
  session.generation++
  const scopedFilterHtml = await render('/src/components/FilterBar.vue')
  check(
    '★ 普通成员没有人员下拉，也不写数据范围提示',
    // ⚠️ 判据用 `aria-label` / `data-testid` / 那句原文：SSR 会把模板注释一起渲染
    //   出来，而注释里恰好也有「全部人员」「只看本人」这类字样（拿文本当判据会误判），
    //   所以这里同时钉住「那行提示真的没了」，而不是只看下拉在不在。
    !scopedFilterHtml.includes('人员筛选') &&
      !scopedFilterHtml.includes('data-testid="scope-note"') &&
      !scopedFilterHtml.includes('只看本人'),
  )
  check(
    '普通成员保留分组、厂商、模型与时间筛选',
    scopedFilterHtml.includes('分组筛选') &&
      scopedFilterHtml.includes('厂商筛选') &&
      scopedFilterHtml.includes('模型筛选') &&
      scopedFilterHtml.includes('时间范围'),
  )
  const scopedLayoutHtml = await render('/src/layouts/PortalLayout.vue')
  // ⚠️ 判据是身份块里那个 `<small>` 的**内容**，不是「整页有没有出现过这四个字」：
  //   SSR 会把模板注释一起渲染出来，而注释里也会提到「管理员」。
  check('身份标签跟着数据范围走', /<small>\s*普通成员\s*<\/small>/.test(scopedLayoutHtml))
  session.identity = administrator
  session.generation++
  const restoredLayoutHtml = await render('/src/layouts/PortalLayout.vue')
  check(
    '管理员仍有人员下拉与管理员标签',
    filterHtml.includes('人员筛选') && /<small>\s*管理员\s*<\/small>/.test(restoredLayoutHtml),
  )

  const members = useMembersStore(pinia)
  members.storage = { kind: 'mysql', schema_version: 4, available: true, initialized: true }
  const adminHtml = await render('/src/views/AdminView.vue')
  check(
    '管理页独立入口与名单',
    adminHtml.includes('添加成员') && adminHtml.includes('人员列表'),
  )
  check(
    '管理页提供搜索与角色筛选',
    adminHtml.includes('搜索成员') && adminHtml.includes('筛选角色'),
  )
  // 顶部说明文字与三张概览卡（团队成员 / 管理员角色 / 数据库种类）已按需求移除，
  // 所以这里断言的是「不再出现」，而不是原来的「出现 MySQL」。
  check('人员管理不再显示数据库种类概览卡',
    !adminHtml.includes('数据库') && !adminHtml.includes('SQLite') && !adminHtml.includes('MySQL'))
  check('人员管理不混排分组与角色目录',
    !adminHtml.includes('分组目录') && !adminHtml.includes('角色与权限目录') &&
    !adminHtml.includes('分组列表') && !adminHtml.includes('角色列表'))
  check('管理页不再显示凭证文件或可恢复明文', !adminHtml.includes('credentials.json') && !adminHtml.includes('显示 Token'))
  // 人员页与凭证彻底分离：既不签发 / 轮换，也不显示「有效凭证」计数列。
  check('人员管理不再承载凭证功能',
    !adminHtml.includes('上报凭证') && !adminHtml.includes('有效凭证') &&
    !adminHtml.includes('签发') && !adminHtml.includes('轮换'))
  // ★ 「编辑资料」弹框的正文在 SSR 下不渲染（`rendered` 由 mounted 置位），
  //   所以直接渲染表单本体来钉住「姓名 / 分组 / 角色真的在同一张表单里」。
  //   ⚠️ 页面壳那几条断言看不出这件事：角色那一栏曾经只存在于角色管理页，
  //     而两页的页面壳在 SSR 下长得都「正常」。
  const { default: EditMemberForm } = await server.ssrLoadModule('/src/components/EditMemberForm.vue')
  const editableMember = {
    member_id: '00000000-0000-4000-8000-0000000000aa', name: '田文渊', status: 'active',
    groups: [{ group_id: '00000000-0000-4000-8000-0000000000c1', name: '数字建造中心-开发' }],
    roles: [{ role_id: '00000000-0000-4000-8000-0000000000b1', code: 'admin', name: '管理员', permissions: [], is_builtin: true, status: 'active', version: 1 }],
    account: null, active_token_count: 0, version: 5, created_at_ms: 1, updated_at_ms: 1,
  }
  const editHtml = await renderToString(createRenderApp({
    render: () => h(EditMemberForm, {
      member: editableMember, groups: [], roleOptions: [{ value: '00000000-0000-4000-8000-0000000000b1', label: '管理员' }],
      canAssignRoles: true, busy: false,
    }),
  }))
  check('编辑资料表单同时给出姓名、分组与角色',
    editHtml.includes('姓名') && editHtml.includes('aria-label="选择分组"') &&
    editHtml.includes('aria-label="选择角色"') && editHtml.includes('全量替换'))
  const lockedEditHtml = await renderToString(createRenderApp({
    render: () => h(EditMemberForm, { member: editableMember, groups: [], roleOptions: [], canAssignRoles: false, busy: false }),
  }))
  // 没有 `roles:assign` 时角色那一栏必须整块消失：让人填完再被 403 更糟。
  check('没有 roles:assign 时编辑表单不出现角色那一栏',
    !lockedEditHtml.includes('aria-label="选择角色"') && lockedEditHtml.includes('aria-label="选择分组"'))
  const appKeyHtml = await render('/src/views/AppKeyView.vue')
  check('appKey 管理页只在标题里说明两项固定权限',
    appKeyHtml.includes('appKey 管理') && appKeyHtml.includes('权限固定为') &&
    appKeyHtml.includes('上报用量') && appKeyHtml.includes('获取统计信息'))
  // 页面上不再铺权限说明条，也不再逐行展示用途 / 权限列（scope 码只在接口层）。
  check('appKey 管理页不再铺开权限条与范围码',
    !appKeyHtml.includes('usage:write') && !appKeyHtml.includes('不能进入管理页面'))
  check('appKey 管理页主体是凭证列表并呈现归属',
    appKeyHtml.includes('已发放 appKey') && appKeyHtml.includes('标明它发给了谁') &&
    appKeyHtml.includes('搜索人员、分组或凭证提示'))
  // ★ 发放收进弹框：页面上只留一个入口按钮，表单本体在弹框里。
  //   而 Element Plus 的弹框正文在 SSR 下不渲染（`rendered` 由 `onMounted` 置位），
  //   所以那份表单直接渲染组件本体来断言 —— 与下面的交付信息同款。
  check('发放只在标题右侧留一个弹框入口',
    appKeyHtml.includes('发放 appKey') && !appKeyHtml.includes('选择在职成员'))
  const { default: IssueAppKeyForm } = await server.ssrLoadModule('/src/components/IssueAppKeyForm.vue')
  const issueHtml = await renderToString(createRenderApp({
    render: () => h(IssueAppKeyForm, { members: [], canPick: true, busy: false }),
  }))
  // ⚠️ 只断言真的进了 DOM 的东西：`el-select` 的 `el-option` 文案在 SSR 下
  //    不渲染（下拉未展开），能断言的是控件的 aria-label 与说明文字。
  check('发放表单提供选人与有效期入口',
    issueHtml.includes('选择在职成员') && issueHtml.includes('aria-label="有效期"') &&
    issueHtml.includes('有效期可以留空'))
  check('列表提供改有效期入口，并说明过期可以续期',
    appKeyHtml.includes('aria-label="设置有效期"') && appKeyHtml.includes('过期前可以延长有效期'))
  // ⚠️ 行内那五个动作（交付信息 / 有效期 / 轮换 / 吊销 / 删除）**断言不到**：
  //   `el-table` 的表头与单元格在 SSR 下都不渲染（只有空 `<tr>`，见下面角色页那段），
  //   所以这里只钉页面壳里那句「删除只对从未上报过的凭证开放」——
  //   它同时也是使用者唯一能在点按钮之前看到的口径说明。
  check('页面壳写明删除只对从未上报过的凭证开放',
    appKeyHtml.includes('误发且从未上报过的可以删除'))
  /**
   * ★ 分页：`appKeyHtml` 是**空列表**渲染的那一屏，所以它不该出现分页条
   *   （「第 1 / 1 页」加两个点不动的箭头只是噪音）。第二屏塞进比一页多一行的
   *   夹具，断言页脚真的画出来了、且写明页码与页长。
   *
   * ⚠️ 条数按**导出的常量**生成而不是写死 10：页长是这一页的策略，
   *   写死会让「把每页改成 20」变成一条假失败，而不是一次真实的口径变更。
   * ⚠️ 行本身断言不到：`el-table` 的单元格在 SSR 下不渲染（见下面角色页那段），
   *   所以「第一屏只画 10 行」由 `test/pagination.test.ts` 的纯逻辑钉住。
   */
  const { APP_KEY_PAGE_SIZE } = await server.ssrLoadModule('/src/utils/pagination.ts')
  check('★ 只有一页时不画分页条', !appKeyHtml.includes('每页'))
  members.appKeys = Array.from({ length: APP_KEY_PAGE_SIZE + 1 }, (_, index) => ({
    token: {
      token_id: `00000000-0000-4000-8000-0000000001${String(index).padStart(2, '0')}`,
      member_id: '00000000-0000-4000-8000-0000000000c1',
      token_prefix: `p${index}`, label: '上报 appKey', scopes: [], status: 'active' as const,
      version: 1, created_at_ms: 1, expires_at_ms: null, revoked_at_ms: null,
    },
    member: { member_id: '00000000-0000-4000-8000-0000000000c1', name: `成员${index}`, status: 'active' as const, groups: [] },
  }))
  const pagedHtml = await render('/src/views/AppKeyView.vue')
  check('★ 超过一页时页脚写明页码与页长',
    pagedHtml.includes('第 1 / 2 页') && pagedHtml.includes(`每页 ${APP_KEY_PAGE_SIZE} 把`))
  // ★ 分页不参与筛选：搜索框仍然是对**全部**凭证生效的那一个。
  check('分页不改变筛选口径（搜索框仍在，且计数是命中总数）',
    pagedHtml.includes('aria-label="搜索 appKey"') &&
    pagedHtml.includes(`共 ${APP_KEY_PAGE_SIZE + 1} 把`))
  members.appKeys = []
  // ★ 完整明文不落在页面上：连「拿到过明文」这一次也不进 DOM。
  const demoSecret = 'atr-' + 'demo'.repeat(12)
  members.issuedSecret = demoSecret
  const issuedHtml = await render('/src/views/AppKeyView.vue')
  check('签发后页面不出现完整 appKey', !issuedHtml.includes(demoSecret))
  members.dismissSecret()
  // Element Plus 的弹框正文在 SSR 下不渲染（`rendered` 由 mounted 置位），
  // 所以交付信息直接渲染组件本体来断言那几行地址与遮罩。
  const { default: AppKeyDelivery } = await server.ssrLoadModule('/src/components/AppKeyDelivery.vue')
  const deliveryHtml = await renderToString(createRenderApp({
    render: () => h(AppKeyDelivery, { owner: '张三（研发组）', secret: demoSecret, prefix: '' }),
  }))
  const copySource = deliveryHtml.match(/<code id="delivery-text"[^>]*>[\s\S]*?<\/code>/)?.[0] ?? ''
  check('交付信息给出上报与统计的完整地址',
    deliveryHtml.includes('/api/v1/token-usage') && deliveryHtml.includes('/api/v1/stats/*'))
  check('交付信息只在页面上给遮罩形态',
    !!copySource && deliveryHtml.replace(copySource, '').includes('atr-demo…demo') &&
    !deliveryHtml.replace(copySource, '').includes(demoSecret))
  check('完整 appKey 只进剪贴板复制源',
    copySource.includes(`appKey：${demoSecret}`) && deliveryHtml.includes('复制 appKey') &&
    deliveryHtml.includes('复制交付信息'))
  // ★ 明文这一屏不再压警告条：说明就在下面 `appKey` 那一行的旁注里
  //   （「完整值不落在页面上」），弹框顶部再喊一遍只会把要照抄的地址挤下去。
  check('交付信息不再压一条警告条',
    !deliveryHtml.includes('完整 appKey 只显示这一次') && deliveryHtml.includes('完整值不落在页面上'))
  const listedHtml = await renderToString(createRenderApp({
    render: () => h(AppKeyDelivery, { owner: '李四', secret: null, prefix: 'd5788739d349' }),
  }))
  check('列表行的交付信息只有中间省略号的凭证提示',
    listedHtml.includes('d57887…39d349') && listedHtml.includes('只在签发或轮换成功时出现一次') &&
    !listedHtml.includes('复制 appKey'))
  // 角色页在 SSR 下只渲染列表壳（弹框正文要等 mounted 才渲染），
  // ★ 而且 `el-table` 的**表头与单元格也不渲染** —— Element Plus 在服务端只输出空 `<tr>`，
  //   列名与行内容都是客户端渲染的，断言「运营查看者」只会得到一次假失败。
  //   所以这里断言页面壳、两个入口与「数据确实进了表格」（计数文案）；
  //   行级判断（内置标记、状态标签、权限码中文名、停用角色仍留在目录、停用角色不进分配下拉）
  //   已抽到 `views/rolesModel.ts`，由 `test/roles.test.ts` 覆盖。
  members.roles = [
    { role_id: '00000000-0000-4000-8000-000000000001', code: 'admin', name: '管理员', permissions: ['members:manage', 'roles:assign'], is_builtin: true, status: 'active', version: 1 },
    { role_id: '00000000-0000-4000-8000-0000000000a1', code: 'ops-viewer', name: '运营查看者', permissions: ['stats:read'], is_builtin: false, status: 'disabled', version: 3 },
  ]
  members.permissions = [{ code: 'stats:read', description: 'stats:read' }]
  const rolesHtml = await render('/src/views/RolesView.vue')
  // 失败时把缺的标签一并报出来：只说「断言失败」会让人再跑一遍才知道少了什么。
  const roleLabels = ['角色管理', '角色列表', '搜索角色名称或标识', '筛选角色状态', '新建角色', '分配角色', '共 2 个角色']
  const roleMissing = roleLabels.filter((label) => !rolesHtml.includes(label))
  check(`角色管理独立展示列表、搜索、状态筛选与两个入口${roleMissing.length ? `（缺 ${roleMissing.join('、')}）` : ''}`, roleMissing.length === 0)
  check('角色页说明内置角色不可改写',
    rolesHtml.includes('内置角色由服务端维护，不能改名、改权限或停用'))
  check('角色管理不混排人员或分组列表', !rolesHtml.includes('人员列表') && !rolesHtml.includes('分组列表'))
  const groupsHtml = await render('/src/views/GroupsView.vue')
  check('分组管理独立展示列表、搜索、状态筛选与新增入口',
    ['分组管理', '分组列表', '搜索分组', '筛选分组状态', '添加分组'].every((label) => groupsHtml.includes(label)))
  check('分组管理不混排人员或角色列表', !groupsHtml.includes('人员列表') && !groupsHtml.includes('角色列表'))
  // ★ 多对多是这一页最容易误解的地方：副标题必须写清「一个人可属于多个分组」，
  //   否则管理员会以为归属是单选，看到分组排行求和不等时再去查一个不存在的 bug。
  check('分组管理写明成员与分组是多对多',
    groupsHtml.includes('一名成员可同时属于多个分组') &&
    groupsHtml.includes('用量会按其所属的每个分组统计'))
  const providersHtml = await render('/src/views/ProvidersView.vue')
  // ⚠️ 文案一律按**当前源码**写（与上面管理页标题同一条纪律）：2026-10 起这一页按
  //   「生产系统」收敛 —— 页头与卡片里的长篇讲解（折叠语义 / 匹配规则 / 逐字一致……）
  //   全部删除，只留标题、筛选、列表与入口。那些约束现在只写在**表单提示**里，
  //   而 `el-dialog` 未打开时 SSR 不渲染内容 ⇒ 这里断言不到；照旧文案断言只会变成
  //   「页面已经按新形态改对了」的假失败。
  check('供应商模型归一化独立展示名字列表、搜索、作用对象、作用范围与新增入口',
    ['供应商模型归一化', '归一化名字列表', '搜索原始名或归一化名', '全部作用对象', '全部作用范围', '添加规则', '全部展开'].every((label) => providersHtml.includes(label)))
  check('供应商模型归一化给出名字数与规则数的对照',
    providersHtml.includes('个名字') && providersHtml.includes('条规则'))
  // ★ 未配规则的项回落**原始名**这条口径仍在页面上（空表说明那一句）——
  //   删掉的只是围绕它的那段讲解，不是这条事实本身。
  check('供应商模型归一化说明没有规则时仍按原始名展示',
    providersHtml.includes('所有供应商与模型都按原始名展示'))
  // ★ 回归闸门：删掉的整段讲解最容易被「顺手再加回来」。这里钉住它**不回来** ——
  //   回来就亮红，而不是让人再对着截图肉眼比一遍。
  check('★ 供应商模型归一化不再堆页头 / 卡片长说明',
    !providersHtml.includes('一条规则只折叠一个维度') &&
    !providersHtml.includes('没有配规则的项保持自己的原始名') &&
    !providersHtml.includes('明细里始终同时显示原值'))
  check('供应商归一化不混排人员或分组列表', !providersHtml.includes('人员列表') && !providersHtml.includes('分组列表'))
  const projectsHtml = await render('/src/views/ProjectsView.vue')
  // ⚠️ 与供应商页同一条纪律：这一页也只留标题、筛选、列表与入口。
  check('项目归一化独立展示项目列表、搜索、作用范围与新增入口',
    // ⚠️ 占位符按**当前源码**写：这一页的搜索同时匹配仓库名 / 目录前缀与项目名，
    //   输入框占位语是「搜索仓库名或项目名」。
    ['项目归一化', '项目列表', '搜索仓库名或项目名', '全部作用范围', '添加规则', '全部展开'].every((label) => projectsHtml.includes(label)))
  check('项目归一化给出项目数与规则数的对照',
    projectsHtml.includes('个项目') && projectsHtml.includes('条规则'))
  // ★ 未命中回落「目录最后一段」的旧口径仍在页面上（空表说明那一句）；
  //   前缀匹配的细节（分隔符边界 / 最长优先 / 尾部分隔符）改由**表单提示**承担。
  check('项目归一化说明没有规则时仍按「目录最后一段」显示',
    projectsHtml.includes('所有目录都按「目录最后一段」显示'))
  check('★ 项目归一化不再堆页头 / 卡片长说明',
    !projectsHtml.includes('路径分隔符边界') &&
    !projectsHtml.includes('前缀最长的胜出') &&
    !projectsHtml.includes('会被自动去掉'))
  check('项目归一化不混排人员或分组列表', !projectsHtml.includes('人员列表') && !projectsHtml.includes('分组列表'))
  const pricingHtml = await render('/src/views/PricingView.vue')
  check('模型单价独立展示计价目录与新增入口',
    ['模型单价', '计价目录', '新增单价'].every((label) => pricingHtml.includes(label)))
  // ★ 2026-10 起**不再有任何内置价目表**：这一页不许再出现「用内置种子价初始化」，
  //   它的旧形态是「一键把一屏没核对过的官方零售价写进库」，那正是被删掉的东西。
  check('★ 计价页不得再出现「内置种子价」入口',
    !pricingHtml.includes('内置种子价') && !pricingHtml.includes('种子'))
  // ★ 生产形态（2026-10）：单价口径不再用整段文字讲。删掉的是**讲解**，
  //   不是口径本身 —— 「未计价 ≠ 0 元」这句仍以空表说明的形式留在页面上。
  check('模型单价说明没有单价时用量是「未计价」而不是 0 元',
    pricingHtml.includes('把全部用量标成「未计价」') && pricingHtml.includes('而不是 0 元'))
  check('★ 模型单价不再堆页头 / 卡片长说明',
    !pricingHtml.includes('整数微元') &&
    !pricingHtml.includes('另一套四个数') &&
    !pricingHtml.includes('自建计价永远不会等于财务账单'))
  check('模型单价不混排人员或分组列表', !pricingHtml.includes('人员列表') && !pricingHtml.includes('分组列表'))
  const allHtml =
    loginHtml +
    dashboardHtml +
    analysisHtml +
    recordsHtml +
    diagnosticsHtml +
    adminHtml +
    appKeyHtml +
    issuedHtml +
    rolesHtml +
    groupsHtml +
    providersHtml
  // ★ 这条断言被**改写过**（原来是「全站不出现金额」）：v7 起单价有了来源，
  //   `/pricing` 这一页的主体就是单价（它当然要显示 `CNY` 与 `¥`），
  //   所以「不出现金额」现在指的是**统计页**——用量总览 / 分析 / 明细 / 诊断 / 管理页
  //   依然一个字都不显示金额。它们的数据来自 `/api/v1/stats/*`，而那些接口
  //   在 `cost:read` 之外**整个 `cost` 字段都不发**，页面也就无从显示。
  //   把 `pricingHtml` 拼进 `allHtml` 会让这条断言重新变成「全站不许有货币符号」，
  //   那与「页面要能让人核对单价」直接冲突 —— 于是它只会被删掉，而不是被满足。
  for (const term of ['消费金额', 'CNY', '¥', '充值余额', '80,642,909'])
    check(`统计页不包含金额或旧 mock：${term}`, !allHtml.includes(term))
  // ── 用量分布行下钻 ────────────────────────────────────────────────────
  // 1) 可点击能力默认关闭：只有显式 clickable 且行带服务端 selector 才有入口。
  // Vue 开发模式 SSR 会原样输出模板注释，断言前先去掉，避免注释里的词把
  // 「没有费用 / 没有按钮」这类否定断言误判；这与页面真实可见文本无关。
  const stripHtmlComments = (html: string): string =>
    html.replace(/<!--[\s\S]*?-->/g, '')
  const collectColumnSlots = async (
    component: Component,
    props: Record<string, unknown>,
  ): Promise<Array<{ label: string; slot: Slot | undefined }>> => {
    const out: Array<{ label: string; slot: Slot | undefined }> = []
    const app = createRenderApp({ render: () => h(component, props) })
    app.mixin({
      created() {
        if (this.$options.name === 'ElTableColumn')
          out.push({ label: String(this.$props.label), slot: this.$slots.default })
      },
    })
    await renderToString(app)
    return out
  }
  const renderColumnSlot = async (slot: Slot | undefined, row: unknown): Promise<string> =>
    stripHtmlComments(
      await renderToString(createSSRApp({ render: () => h('td', slot?.({ row })) })),
    )
  const drillableRow: BreakdownRow = {
    ...modelRow,
    key: 'acme',
    selector: { dimension: 'provider', value: 'acme' },
  }
  const clickableCols = await collectColumnSlots(BreakdownTable, {
    rows: [drillableRow],
    clickable: true,
  })
  const clickableFirst = await renderColumnSlot(clickableCols[0]?.slot, drillableRow)
  check(
    '★ 仅显式开启 clickable 的分布表首列为行提供键盘可达按钮',
    clickableFirst.includes('<button') &&
      clickableFirst.includes('查看「acme」的用量下钻') &&
      clickableFirst.includes('acme'),
  )
  const plainCols = await collectColumnSlots(BreakdownTable, { rows: [drillableRow] })
  const plainFirst = await renderColumnSlot(plainCols[0]?.slot, drillableRow)
  check(
    '★ 未传 clickable（概览分组排行 / 人员详情）时没有新增按钮',
    !plainFirst.includes('<button'),
  )
  const noSelectorCols = await collectColumnSlots(BreakdownTable, {
    rows: [modelRow],
    clickable: true,
  })
  const noSelectorFirst = await renderColumnSlot(noSelectorCols[0]?.slot, modelRow)
  check(
    '★ 旧服务端行没有 selector 时即使开启 clickable 也不可点',
    !noSelectorFirst.includes('<button'),
  )

  // 2) 抽屉正文（el-drawer 外壳单独渲染）。所有状态都直接落在独立的 drill store 上，
  //    不经过网络，也不改 dashboard 的主表数据。
  const { useDrilldownStore } = await server.ssrLoadModule('/src/stores/drilldown.ts')
  const { default: DrilldownPanel } = await server.ssrLoadModule('/src/components/DrilldownPanel.vue')
  const { default: DrilldownDrawer } = await server.ssrLoadModule('/src/components/DrilldownDrawer.vue')
  const { drillSplitOptions } = await server.ssrLoadModule('/src/types/portal.ts')
  const drill = useDrilldownStore(pinia)
  const drillWindow = { from: 1000, to: 2000, label: '最近 7 天（自然日）' }
  const drillSummary = {
    totalTokens: 1500,
    inputTokens: 15,
    outputTokens: 2,
    cacheReadTokens: 1483,
    cacheWriteTokens: 0,
    calls: 3,
    cacheHitRate: 0.943,
  }
  const drillUserRow: BreakdownRow = {
    key: '00000000-0000-4000-8000-000000000002',
    label: '张三',
    member_id: '00000000-0000-4000-8000-000000000002',
    group_names: ['研发组'],
    ...drillSummary,
  }
  const drillFilters = {
    period: 'last7d',
    providers: ['acme'],
    sources: ['codex'],
    model: 'qwen',
    users: [],
    groups: [],
    customFrom: '',
    customTo: '',
  }
  const setDrill = (overrides: Record<string, unknown> = {}): void => {
    Object.assign(drill, {
      open: true,
      openTicket: 1,
      selector: { dimension: 'provider-model', value: 'open/router/org/model/v1' },
      valueLabel: 'open/router/org/model/v1',
      windowSnapshot: { ...drillWindow },
      filtersSnapshot: { ...drillFilters },
      splitBy: 'user',
      summary: { ...drillSummary },
      rows: [drillUserRow],
      records: null,
      recordPage: 1,
      loading: false,
      refreshing: false,
      error: null,
      consistencyError: null,
      notLatest: false,
      rowMissing: false,
      ...overrides,
    })
  }
  const renderDrillPanel = async (): Promise<string> =>
    stripHtmlComments(
      await renderToString(createRenderApp({ render: () => h(DrilldownPanel) })),
    )

  setDrill()
  const drillHtml = await renderDrillPanel()
  check(
    '★ 抽屉正文含只读条件区、服务端汇总与默认按人员子视图',
    drillHtml.includes('时间窗：') &&
      drillHtml.includes('最近 7 天（自然日）') &&
      drillHtml.includes('厂商筛选') &&
      drillHtml.includes('acme') &&
      drillHtml.includes('模型筛选') &&
      drillHtml.includes('qwen') &&
      drillHtml.includes('来源') &&
      drillHtml.includes('Codex') &&
      drillHtml.includes('计费总量') &&
      drillHtml.includes('1,500') &&
      drillHtml.includes('未缓存输入') &&
      drillHtml.includes('输出') &&
      drillHtml.includes('缓存读') &&
      drillHtml.includes('缓存写入') &&
      drillHtml.includes('调用次数') &&
      drillHtml.includes('缓存命中率') &&
      drillHtml.includes('94.3%') &&
      drillHtml.includes('按人员') &&
      drillHtml.includes('调用明细'),
  )
  check(
    '无 cost:read（cost 字段缺席）时抽屉不出现任何费用标签、币种或未计价',
    !drillHtml.includes('费用（估算）') &&
      !drillHtml.includes('未计价') &&
      !drillHtml.includes('CNY') &&
      !drillHtml.includes('¥'),
  )
  const allDrillSplitLabels = ['按人员', '按项目', '按模型', '按厂商', '按来源', '调用明细']
  for (const dimension of ['provider-model', 'model', 'provider', 'source', 'project'] as const) {
    setDrill({
      selector: { dimension, value: '值-测试' },
      valueLabel: '值-测试',
    })
    const matrixHtml = await renderDrillPanel()
    const allowed = drillSplitOptions(dimension).map((option: { label: string }) => option.label)
    check(
      `抽屉子视图矩阵按 shared 矩阵去掉固定维度：${dimension}`,
      allowed.every((label: string) => matrixHtml.includes(`>${label}<`)) &&
        allDrillSplitLabels
          .filter((label) => !allowed.includes(label))
          .every((label) => !matrixHtml.includes(`>${label}<`)),
    )
  }
  setDrill({ summary: null, rows: [], loading: true })
  const drillLoadingHtml = await renderDrillPanel()
  check(
    '抽屉首次加载时显示骨架且不显示 0 合计',
    drillLoadingHtml.includes('el-skeleton') &&
      drillLoadingHtml.includes('aria-busy="true"') &&
      !drillLoadingHtml.includes('调用次数'),
  )
  setDrill({ summary: null, rows: [], rowMissing: true })
  const drillMissingHtml = await renderDrillPanel()
  check(
    '抽屉行已无数据空态保留标题/条件并给出重试，不显示旧合计',
    drillMissingHtml.includes('当前条件下该行已无数据') &&
      drillMissingHtml.includes('最近 7 天（自然日）') &&
      drillMissingHtml.includes('<button') &&
      drillMissingHtml.includes('重试') &&
      !drillMissingHtml.includes('1,500'),
  )
  setDrill({ summary: null, rows: [], error: '读取失败，请重试' })
  const drillErrorHtml = await renderDrillPanel()
  check(
    '抽屉错误显示服务端原因与重试按钮',
    drillErrorHtml.includes('读取失败，请重试') &&
      drillErrorHtml.includes('<button') &&
      drillErrorHtml.includes('重试'),
  )
  setDrill({ error: '网络连接失败', notLatest: true })
  const drillStaleHtml = await renderDrillPanel()
  check(
    '抽屉刷新失败保留上次成功数据并明确标注非最新',
    drillStaleHtml.includes('当前展示的是上一次成功获取的数据（非最新）') &&
      drillStaleHtml.includes('网络连接失败') &&
      drillStaleHtml.includes('1,500') &&
      drillStaleHtml.includes('<button') &&
      drillStaleHtml.includes('重试'),
  )
  setDrill({ consistencyError: '拆分合计与汇总不一致' })
  const drillInconsistentHtml = await renderDrillPanel()
  check(
    '抽屉把守恒异常暴露为错误，不当作正常空态',
    drillInconsistentHtml.includes('服务端返回的数据不一致') &&
      drillInconsistentHtml.includes('拆分合计与汇总不一致'),
  )
  const pricedDrillCost = {
    costs: [{ currency: 'CNY', amountMicro: 1_234_567 }],
    pricedTokens: 1500,
    unpricedTokens: 0,
    totalTokens: 1500,
    pricedRate: 1,
    unpricedRate: 0,
    pricing: { pricingSource: 'db' as const, pricingSyncedAt: null },
  }
  setDrill({ summary: { ...drillSummary, cost: pricedDrillCost } })
  const pricedDrillHtml = await renderDrillPanel()
  check(
    '抽屉有费用权限且已计价时显示费用估算与金额',
    pricedDrillHtml.includes('费用（估算）') &&
      pricedDrillHtml.includes('¥') &&
      !pricedDrillHtml.includes('未计价'),
  )
  setDrill({
    summary: {
      ...drillSummary,
      cost: {
        ...pricedDrillCost,
        costs: [],
        pricedTokens: 0,
        unpricedTokens: 1500,
        pricedRate: 0,
        unpricedRate: 1,
      },
    },
  })
  const unpricedDrillHtml = await renderDrillPanel()
  check(
    '抽屉有权限但未计价时显示未计价与比例，不显示 ¥0',
    unpricedDrillHtml.includes('费用（估算）') &&
      unpricedDrillHtml.includes('未计价') &&
      unpricedDrillHtml.includes('未计价 100.0%') &&
      !unpricedDrillHtml.includes('¥0'),
  )
  setDrill({
    summary: {
      ...drillSummary,
      cost: {
        ...pricedDrillCost,
        costs: [
          { currency: 'CNY', amountMicro: 1_200 },
          { currency: 'USD', amountMicro: 500 },
        ],
      },
    },
  })
  const multiDrillHtml = await renderDrillPanel()
  check(
    '抽屉多币种按 + 连接展示，绝不相加',
    multiDrillHtml.includes('费用（估算）') &&
      multiDrillHtml.includes('+') &&
      multiDrillHtml.includes('¥') &&
      multiDrillHtml.includes('$'),
  )
  setDrill()
  const drawerHtml = stripHtmlComments(
    await renderToString(createRenderApp({ render: () => h(DrilldownDrawer) })),
  )
  check(
    '抽屉标题包含维度名与被点击行的完整显示值',
    drawerHtml.includes('用量下钻 · 厂商 / 模型 · open/router/org/model/v1'),
  )
  drill.close()

  // 3) 调用明细的归一化项目列：可选用（下钻抽屉开启），主明细页默认关闭。
  const { default: RecordsTable } = await server.ssrLoadModule(
    '/src/components/RecordsTable.vue',
  )
  const drillRecord = {
    eventId: 'e-1',
    sessionId: 's-1',
    seq: 1,
    ts: 1000,
    userId: 'u-1',
    provider: 'acme',
    model: 'm-1',
    source: 'dsh',
    totalTokens: 10,
    inputTokens: 10,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cwd: 'D:/raw/path/project',
    project: '归一化项目',
  }
  const recordCols = await collectColumnSlots(RecordsTable, {
    rows: [drillRecord],
    total: 1,
    page: 1,
    pageSize: 20,
    loading: false,
    groups: [],
    showProject: true,
  })
  const recordLabels = recordCols.map((column) => column.label)
  const projectIndex = recordLabels.indexOf('项目')
  check(
    '★ 调用明细的归一化项目列位于模型与来源之间',
    projectIndex > recordLabels.indexOf('模型') &&
      projectIndex < recordLabels.indexOf('来源'),
  )
  const projectCellHtml = await renderColumnSlot(
    recordCols[projectIndex]?.slot,
    drillRecord,
  )
  check(
    '★ 归一化项目列展示服务端 project 字段而不是原始 cwd',
    projectCellHtml.includes('归一化项目') &&
      !projectCellHtml.includes('D:/raw/path/project'),
  )
  const plainRecordCols = await collectColumnSlots(RecordsTable, {
    rows: [drillRecord],
    total: 1,
    page: 1,
    pageSize: 20,
    loading: false,
    groups: [],
  })
  check(
    '主用量明细页默认不显示项目列（showProject 默认关闭）',
    !plainRecordCols.some((column) => column.label === '项目'),
  )
  // ⚠️ 这里**不再**断言「单价的单位」出现在返回的 HTML 里：那句话原本挂在卡片的
  //   长说明上，2026-10 按生产形态删掉后，单位只剩两处载体，而**两处 SSR 都取不到** ——
  //   ① 每格单价的格式化结果（`¥5 / 百万 token`，要有数据才渲染表格）；
  //   ② 表单标签（`el-dialog` 未打开时内容进 teleport，不进返回的 HTML）。
  //   单位换算与格式化本身由 `test/unit-price.test.ts` 钉住。
  // 新能力须实际执行组件树，避免确认卡与文件按钮漏 import 或渲染旧授权。
  const { default: ActionCard } = await server.ssrLoadModule('/src/components/AssistantAction.vue')
  const { default: ArtifactCard } = await server.ssrLoadModule('/src/components/AssistantArtifact.vue')
  const { default: AttachmentCard } = await server.ssrLoadModule('/src/components/AssistantAttachment.vue')
  const assistantHtml = await render('/src/views/AssistantView.vue')
  const { default: SessionList } = await server.ssrLoadModule('/src/components/AssistantSessionList.vue')
  const sessionListProps = {
    sessions: Array.from({ length: 1000 }, (_, index) => ({ session_id: `session-${index}`, title: `历史对话 ${index}`, created_at_ms: 1, updated_at_ms: 2, turn_count: 1 })),
    active: 'session-0', total: 1000, loading: false, hasMore: true, error: '', disabled: false,
    activity: (id: string) => ({ label: id === 'session-0' ? '进行中 · 2 条排队' : '', running: id === 'session-0' }),
  }
  const virtualSessionHtml = await renderToString(createRenderApp({ render: () => h(SessionList, sessionListProps) }))
  check('千条对话仅渲染视口附近的十行，保留总高度与完整列表序号', (virtualSessionHtml.match(/role="listitem"/g)?.length ?? 0) === 10 && virtualSessionHtml.includes('height:64000px') && virtualSessionHtml.includes('aria-setsize="1000"') && !virtualSessionHtml.includes('历史对话 999'))
  check('虚拟对话保持当前选择、运行状态、删除入口与分页提示', virtualSessionHtml.includes('aria-current="true"') && virtualSessionHtml.includes('进行中 · 2 条排队') && virtualSessionHtml.includes('删除对话：历史对话 0') && virtualSessionHtml.includes('向下滚动加载更多'))
  const sessionLoadingHtml = await renderToString(createRenderApp({ render: () => h(SessionList, { ...sessionListProps, sessions: [], loading: true }) }))
  check('对话首屏加载中不会提前显示空列表', sessionLoadingHtml.includes('正在加载对话') && sessionLoadingHtml.includes('aria-busy="true"') && !sessionLoadingHtml.includes('你的对话会出现在这里'))
  const sessionErrorHtml = await renderToString(createRenderApp({ render: () => h(SessionList, { ...sessionListProps, error: '读取失败，请重试' }) }))
  check('对话分页失败保留已加载对话并提供重试', sessionErrorHtml.includes('历史对话 0') && sessionErrorHtml.includes('读取失败，请重试') && sessionErrorHtml.includes('>重试</button>'))
  const sessionEndHtml = await renderToString(createRenderApp({ render: () => h(SessionList, { ...sessionListProps, hasMore: false }) }))
  check('对话末页显示已加载全部', sessionEndHtml.includes('已加载全部对话') && !sessionEndHtml.includes('向下滚动加载更多'))
  check('助手输入框提供多选附件入口并保留输入法快捷键提示', assistantHtml.includes('添加附件') && assistantHtml.includes('type="file"') && assistantHtml.includes('multiple') && assistantHtml.includes('.docx') && assistantHtml.includes('.xlsx') && assistantHtml.includes('.pptx') && assistantHtml.includes('Alt + Enter'))
  check('助手输入框提示包含自定义技能入口', assistantHtml.includes('选择技能（含自定义技能）'))
  // 技能管理弹框的主体（el-dialog 的内容只在客户端渲染，故直接执行这个组件）。
  const { default: SkillForm } = await server.ssrLoadModule('/src/components/AssistantSkillForm.vue')
  const skillFormHtml = await renderToString(createRenderApp({ render: () => h(SkillForm, {
    open: true,
    skills: [
      { skill_id: '11111111-1111-4111-8111-111111111111', command: '/weekly-cost', title: '上周费用', description: '按供应商看上周费用估算', prompt: '生成上周的费用分析报表', visibility: 'private', mine: true, can_delete: true, owner_name: '成员甲', created_at_ms: 1, updated_at_ms: 2 },
      { skill_id: '22222222-2222-4222-8222-222222222222', command: '/sum-tokens', title: '汇总用量', description: '把输入行按模型汇总', prompt: '汇总这些行', visibility: 'private', mine: true, can_delete: true, created_at_ms: 1, updated_at_ms: 3, script: 'return input.rows.length' },
    ],
  }) }))
  // ★ 断言的是「技能由对话生成 + 脚本原文只展示、执行在服务端沙箱」这两件事：
  //   页面里既不该有建技能表单，也不该有可见范围选择器或任何执行脚本的入口。
  check('技能管理弹框说明技能由对话生成、脚本只在服务端沙箱执行且不是平台口径',
    skillFormHtml.includes('技能由对话生成') && skillFormHtml.includes('/create-skill') && skillFormHtml.includes('不会新增数据范围')
    && skillFormHtml.includes('服务端受限沙箱') && skillFormHtml.includes('不是平台统计口径')
    && skillFormHtml.includes('/weekly-cost') && skillFormHtml.includes('删除技能 /weekly-cost')
    && skillFormHtml.includes('含脚本') && skillFormHtml.includes('查看脚本')
    && skillFormHtml.includes('私有 2 / 50') && !skillFormHtml.includes('所有人可见'))
  const sharedSkillFormHtml = await renderToString(createRenderApp({ render: () => h(SkillForm, {
    open: true,
    skills: [{ skill_id: '22222222-2222-4222-8222-222222222222', command: '/sum-tokens', title: '汇总用量', description: '把输入行按模型汇总', prompt: '汇总这些行', visibility: 'public', mine: false, can_delete: false, owner_name: '成员甲', created_at_ms: 1, updated_at_ms: 3, script: 'return input.rows.length' }],
  }) }))
  check('技能管理弹框原样展示脚本原文、标出部门共享，别人的技能只读',
    sharedSkillFormHtml.includes('return input.rows.length') && sharedSkillFormHtml.includes('<pre class="skill-script"')
    && sharedSkillFormHtml.includes('部门共享') && sharedSkillFormHtml.includes('由 成员甲 创建')
    && sharedSkillFormHtml.includes('不可删除') && sharedSkillFormHtml.includes('公开 1 / 100'))
  const attachmentHtml = await renderToString(createRenderApp({ render: () => h(AttachmentCard, { sessionId: '私有会话', attachment: { attachment_id: '上传甲', file_name: '<script>说明</script>.docx', media_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size_bytes: 2048, kind: 'document', extracted_chars: 1200, note: '内容已截断，仅包含前 60,000 字。' } }) }))
  check('上传历史显示文件名、容量、解析范围与下载入口，文件名被转义', attachmentHtml.includes('2.0 KB') && attachmentHtml.includes('已解析 1,200 字') && attachmentHtml.includes('前 60,000 字') && attachmentHtml.includes('下载附件') && attachmentHtml.includes('&lt;script&gt;说明&lt;/script&gt;') && !attachmentHtml.includes('<script>说明</script>'))
  const imageAttachmentHtml = await renderToString(createRenderApp({ render: () => h(AttachmentCard, { sessionId: '私有会话', attachment: { attachment_id: '图甲', file_name: '截图.png', media_type: 'image/png', size_bytes: 512, kind: 'image' } }) }))
  check('私有图片历史显示可下载文件卡，不产生受保护图片的坏图', imageAttachmentHtml.includes('截图.png') && imageAttachmentHtml.includes('下载附件') && !imageAttachmentHtml.includes('<img'))
  const capabilityNow = Date.now()
  const actionFixture = { action_id: 'a', session_id: 's', title: '删除项目规则', description: '原始用量保留，后续查询回落剩余规则', resource: 'projects', operation: 'delete', target_label: '<script>规则甲</script>', expires_at_ms: capabilityNow + 60_000, status: 'pending' }
  const actionHtml = await renderToString(createRenderApp({ render: () => h(ActionCard, { action: actionFixture }) }))
  check('助手删除卡显示对象、后果与独立确认按钮', actionHtml.includes('确认删除') && actionHtml.includes('取消操作') && actionHtml.includes('原始用量保留') && actionHtml.includes('在对话中回复同意不会执行'))
  check('助手动作目标作为文本转义', !actionHtml.includes('<script>规则甲</script>') && actionHtml.includes('&lt;script&gt;规则甲&lt;/script&gt;'))
  const expiredHtml = await renderToString(createRenderApp({ render: () => h(ActionCard, { action: { ...actionFixture, expires_at_ms: capabilityNow - 1 } }) }))
  check('历史过期动作不可再次确认', expiredHtml.includes('已过期') && !expiredHtml.includes('确认删除'))
  const artifactFixture = { artifact_id: 'f', session_id: 's', title: '用量报告', format: 'html', file_name: '用量报告.html', size_bytes: 1024, created_at_ms: capabilityNow, download_path: '/api/v1/assistant/artifacts/f/download', note: '已导出 1 / 200 行。仅本次返回数据；其余行未包含。' }
  const artifactHtml = await renderToString(createRenderApp({ render: () => h(ArtifactCard, { artifact: artifactFixture }) }))
  check('HTML 文件默认仅下载，分享说明包含数据与持链接访问语义', artifactHtml.includes('下载文件') && artifactHtml.includes('创建分享链接') && artifactHtml.includes('包含文件中的数据') && artifactHtml.includes('任何持有链接的人') && !artifactHtml.includes('复制链接'))
  check('文件卡明确说明实际导出范围，不能把部分文件当全量', artifactHtml.includes('已导出 1 / 200 行') && artifactHtml.includes('其余行未包含'))
  const sharedHtml = await renderToString(createRenderApp({ render: () => h(ArtifactCard, { artifact: { ...artifactFixture, share: { url: 'https://example.test/share/random', expires_at_ms: capabilityNow + 60_000 } } }) }))
  check('已分享文件显示到期时间、复制与撤销', sharedHtml.includes('复制链接') && sharedHtml.includes('撤销分享') && sharedHtml.includes('到期时间'))
  const excelHtml = await renderToString(createRenderApp({ render: () => h(ArtifactCard, { artifact: { ...artifactFixture, format: 'xlsx', file_name: '用量报告.xlsx' } }) }))
  check('Excel 文件可下载并没有 HTML 分享入口', excelHtml.includes('下载文件') && !excelHtml.includes('创建分享链接'))
  await router.push('/projects?search=' + encodeURIComponent('助手项目甲'))
  const searchedProjects = await render('/src/views/ProjectsView.vue')
  const { useAssistantPageSearch } = await server.ssrLoadModule('/src/utils/assistantPageSearch.ts')
  const searchStateHtml = await renderToString(createRenderApp({ setup: () => { const search = useAssistantPageSearch(); return () => h('span', search.value) } }))
  // Element Plus 在 mounted 后写入原生 input.value，SSR 不输出该属性，需核对同一搜索状态。
  check('管理页面读取助手导航搜索条件', searchedProjects.includes('搜索规则') && searchStateHtml.includes('助手项目甲'))
  session.expire()
  await router.push('/analysis')
  check('退出后无法进入统计路由', router.currentRoute.value.name === 'login')
  // ★ 漏 import 的组件在这里统一收口（见文件上方 `console.warn` 那段注释）：
  //   失败时把组件名报出来，否则「哪一页漏了哪个」还得再跑一遍才知道。
  check(
    `没有未解析的组件（漏 import 的 el-* 会在这里现形）${unresolved.size ? `：${[...unresolved].sort().join('、')}` : ''}`,
    unresolved.size === 0,
  )
  if (failures.length) {
    console.error(failures.join('\n'))
    process.exitCode = 1
  } else console.log('全部渲染与路由断言通过。')
} finally {
  disposePinia(pinia)
  await server.close()
}
