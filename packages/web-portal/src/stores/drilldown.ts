/**
 * 用量分布行下钻的独立状态机。
 *
 * 与 dashboard 的 `detail`（人员详情）和主表 `requestSeq` 完全分开：
 *  - 打开 / 关闭抽屉不调用 `load()`、不清主表 `breakdown`、不改主表
 *    `filters` / `breakdownBy` / `page`，也不碰分布表组件内部的搜索与页码；
 *  - 所有在途请求凭本 store 的 `requestSeq` 与 `session.generation` 决定是否落状态；
 *  - 主表同范围刷新成功时拿新响应里的绝对 `window` 重取**当前**子视图，
 *    保留 split / 明细页码；用户改筛选、时间窗或主表分布页签时关闭。
 *
 * ★ 时间只认主表响应给出的绝对 `window.from` / `window.to`，下钻请求不再发
 *   `period`（`fetchDrilldown` 会强制去掉）。本 store 不计算任何指标，只保存
 *   服务端结果；`drilldownConservationError()` 只是把服务端返回的拆分与汇总
 *   对一下，发现不一致时暴露错误，绝不拿它生成展示值。
 */
import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import {
  STATS_DRILL_SPLITS,
  type BreakdownResponse,
  type BreakdownRow,
  type RecordsResponse,
  type StatsDrillDimension,
  type StatsDrillSelector,
  type StatsDrillSplitBy,
  type StatsDrillSummary,
  type StatsWindow,
} from '@ai-token-report/shared'
import {
  DRILLDOWN_RECORD_PAGE_SIZE,
  fetchDrilldown,
  withAbsoluteWindow,
  type PortalFilter,
} from '../api/portal.js'
import {
  breakdownRowLabelOf,
  drillSplitOptions,
} from '../types/portal.js'
import {
  buildFilter,
  useDashboardStore,
  type DashboardFilters,
} from './dashboard.js'
import { useSessionStore } from './session.js'

export type DrilldownLoadMode =
  | 'initial'
  | 'switch'
  | 'page'
  | 'refresh'
  | 'retry'

/** 字段名与主表分布行同列；逐项比较是为暴露服务端不一致，不拿合计生成展示值。 */
const CONSERVED_FIELDS = [
  'totalTokens',
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'calls',
] as const

/**
 * 检查服务端返回的拆分行合计是否等于本次下钻汇总。
 *
 * 返回 `null` 表示一致；否则返回一条可供页面暴露错误的说明。搜索 / 排序 /
 * 翻页只影响展示，传入的必须是**全量**响应行。⚠️ 这里只做校验，绝不把
 * 校验用的和拿去替代 `summary`。
 */
export function drilldownConservationError(
  summary: StatsDrillSummary,
  rows: readonly BreakdownRow[],
): string | null {
  for (const field of CONSERVED_FIELDS) {
    const total = rows.reduce((sum, row) => sum + row[field], 0)
    if (total !== summary[field]) {
      return `服务端返回的拆分合计与汇总不一致（${field}: ${total} ≠ ${summary[field]}），请重试`
    }
  }
  return null
}

function isAllowedSplit(
  dimension: StatsDrillDimension,
  split: StatsDrillSplitBy,
): boolean {
  return (STATS_DRILL_SPLITS[dimension] as readonly string[]).includes(split)
}

function hasSelector(
  rows: readonly BreakdownRow[],
  selector: StatsDrillSelector,
): boolean {
  return rows.some(
    (row) =>
      row.selector?.dimension === selector.dimension &&
      row.selector.value === selector.value,
  )
}

function cloneFilters(filters: DashboardFilters): DashboardFilters {
  return {
    ...filters,
    providers: [...filters.providers],
    sources: [...filters.sources],
    users: [...filters.users],
    groups: [...filters.groups],
    ...(filters.exactRange ? { exactRange: { ...filters.exactRange } } : {}),
  }
}

export const useDrilldownStore = defineStore('portal-drilldown', () => {
  const dashboard = useDashboardStore()
  const session = useSessionStore()

  const open = ref(false)
  /** 每次真正绑定一个新行（含抽屉仍开着时换行）都递增，供内容组件重挂载重置本地搜索/排序。 */
  const openTicket = ref(0)
  const selector = ref<StatsDrillSelector | null>(null)
  /** 与主表首列完全相同的展示文本（来源按展示名、其余按 key）。 */
  const valueLabel = ref('')
  const windowSnapshot = ref<StatsWindow | null>(null)
  const baseSnapshot = ref<PortalFilter | null>(null)
  /** 条件区只读展示用：打开时已生效的主表筛选快照。 */
  const filtersSnapshot = ref<DashboardFilters | null>(null)
  /** 打开时的主表筛选 + 分布页签指纹；变化即关闭，不跨条件刷新。 */
  const boundScopeKey = ref('')
  const splitBy = ref<StatsDrillSplitBy>('user')
  const summary = ref<StatsDrillSummary | null>(null)
  const rows = ref<BreakdownRow[]>([])
  const records = ref<RecordsResponse | null>(null)
  const recordPage = ref(1)
  const loading = ref(false)
  const refreshing = ref(false)
  const error = ref<string | null>(null)
  const consistencyError = ref<string | null>(null)
  /** 主表刷新 / 抽屉刷新失败后仍展示上一次成功数据时为真。 */
  const notLatest = ref(false)
  /** 主表新 rows 中已找不到当前 selector（或汇总 calls=0）。 */
  const rowMissing = ref(false)

  let requestSeq = 0

  /** 与主表一致的有效筛选指纹：周期字符串、分组、人员、来源等全算。 */
  const scopeKey = computed(() =>
    JSON.stringify([dashboard.breakdownBy, dashboard.filters]),
  )
  const splitOptions = computed(() =>
    selector.value ? drillSplitOptions(selector.value.dimension) : [],
  )

  function buildSnapshot(window: StatsWindow): PortalFilter | null {
    const built = buildFilter(dashboard.filters)
    if (built.error) return null
    return withAbsoluteWindow(
      { ...built.filter, users: [...dashboard.filters.users] },
      window,
    )
  }

  /**
   * 写入绝对窗口。`keepLabel` 用于 `/drilldown` 的回显：服务端只收到显式
   * from/to，`parseWindow()` 会据此生成绝对区间文案，未必等于主表响应里
   * 那个具名周期的人话标签（例如「最近 7 天（自然日）」）。条件区要显示
   * 与主表数据上下文同一份标签，所以回显时只采纳 from/to，保留主表 label。
   */
  function applyWindow(window: StatsWindow, keepLabel = false): void {
    const label =
      keepLabel && windowSnapshot.value ? windowSnapshot.value.label : window.label
    windowSnapshot.value = { from: window.from, to: window.to, label }
    const snapshot = buildSnapshot(window)
    if (snapshot) baseSnapshot.value = snapshot
  }

  function clearRequestFlags(): void {
    loading.value = false
    refreshing.value = false
  }

  function close(): void {
    ++requestSeq
    open.value = false
    selector.value = null
    valueLabel.value = ''
    windowSnapshot.value = null
    baseSnapshot.value = null
    filtersSnapshot.value = null
    boundScopeKey.value = ''
    splitBy.value = 'user'
    summary.value = null
    rows.value = []
    records.value = null
    recordPage.value = 1
    clearRequestFlags()
    error.value = null
    consistencyError.value = null
    notLatest.value = false
    rowMissing.value = false
  }

  function showError(message: string, preserveOldData: boolean): void {
    error.value = message
    if (preserveOldData) notLatest.value = true
  }

  /**
   * 主表刷新失败（或其它统计请求失败）时，抽屉保留旧数据但标注非最新。
   * 筛选变化由 scopeKey 的 watch 关闭；这里只在仍属同范围时标记。
   */
  function noteMainFailure(message: string | null): void {
    if (!open.value || !message) return
    if (scopeKey.value !== boundScopeKey.value) return
    notLatest.value = true
    error.value = message
  }

  function markRowMissing(): void {
    ++requestSeq
    summary.value = null
    rows.value = []
    records.value = null
    clearRequestFlags()
    error.value = null
    consistencyError.value = null
    notLatest.value = false
    rowMissing.value = true
  }

  /** 主表收到同范围的新一轮 `/breakdown`（带新 window 与 rows）时对齐抽屉。 */
  function syncWithMain(next: BreakdownResponse | null): void {
    if (!open.value || !selector.value) return
    if (scopeKey.value !== boundScopeKey.value) return
    if (!next || next.by !== selector.value.dimension || !next.window) return
    applyWindow(next.window)
    if (!hasSelector(next.rows, selector.value)) {
      markRowMissing()
      return
    }
    rowMissing.value = false
    if (summary.value === null) void fetchCurrent('retry')
    else void fetchCurrent('refresh')
  }

  async function fetchCurrent(
    mode: DrilldownLoadMode,
    allowClamp = true,
  ): Promise<void> {
    if (
      !open.value ||
      !selector.value ||
      !windowSnapshot.value ||
      !baseSnapshot.value
    )
      return
    const seq = ++requestSeq
    const generation = session.generation
    const currentSelector = selector.value
    const requestedSplit = splitBy.value
    const requestedPage = recordPage.value
    const preserve = mode === 'refresh'

    if (preserve) {
      refreshing.value = true
    } else {
      loading.value = true
      refreshing.value = false
      notLatest.value = false
      if (mode === 'initial') summary.value = null
      if (mode === 'initial' || mode === 'switch' || mode === 'retry') {
        rows.value = []
        records.value = null
      } else if (mode === 'page') {
        records.value = null
      }
    }
    error.value = null
    consistencyError.value = null

    const result = await fetchDrilldown(
      baseSnapshot.value,
      currentSelector,
      windowSnapshot.value,
      requestedSplit,
      requestedPage,
    )
    if (
      seq !== requestSeq ||
      generation !== session.generation ||
      !open.value
    )
      return
    loading.value = false
    refreshing.value = false

    if (!result.ok) {
      if (result.status === 401) {
        session.expire('登录已失效，请重新登录')
        close()
        return
      }
      const message =
        result.status === 503
          ? `服务端暂未就绪：${result.error}`
          : result.error
      showError(message, preserve)
      return
    }

    const data = result.data
    if (
      data.split_by !== requestedSplit ||
      data.selector.dimension !== currentSelector.dimension ||
      data.selector.value !== currentSelector.value
    ) {
      consistencyError.value =
        '服务端返回的下钻范围与当前选择不一致，请重试'
      return
    }

    // 服务端回显的 window 才是这一次请求实际使用的窗口；让后续请求沿用它。
    if (data.window) applyWindow(data.window, true)

    // 行在当前条件下已无数据（并发下点击时的行可能刚消失）：
    // 明确空态，不展示 0 或旧合计，也不当作正常子视图数据。
    if (data.summary.calls === 0) {
      summary.value = null
      rows.value = []
      records.value = null
      rowMissing.value = true
      error.value = null
      consistencyError.value = null
      notLatest.value = false
      return
    }
    rowMissing.value = false

    if (requestedSplit === 'records') {
      const page = data.records
      if (!page) {
        consistencyError.value = '服务端没有返回调用明细，请重试'
        return
      }
      if (page.total !== data.summary.calls) {
        consistencyError.value = `服务端返回的调用明细总数（${page.total}）与汇总调用次数（${data.summary.calls}）不一致，请重试`
        return
      }
      const lastPage = Math.max(
        1,
        Math.ceil(page.total / DRILLDOWN_RECORD_PAGE_SIZE),
      )
      if (requestedPage > lastPage) {
        // total 变小后页码越界：夹到末页并**只**重取一次，绝不显示空页。
        recordPage.value = lastPage
        if (allowClamp) {
          await fetchCurrent(preserve ? 'refresh' : 'page', false)
          return
        }
      }
      if (page.total > 0 && page.rows.length === 0) {
        consistencyError.value =
          '服务端返回的调用明细为空，但汇总调用次数大于 0，请重试'
        return
      }
      summary.value = data.summary
      rows.value = []
      records.value = page
    } else {
      const list = data.rows
      if (!list) {
        consistencyError.value = '服务端没有返回拆分数据，请重试'
        return
      }
      summary.value = data.summary
      rows.value = list
      const mismatch = drilldownConservationError(data.summary, list)
      if (mismatch) {
        consistencyError.value = mismatch
        return
      }
    }

    // 与主表当前整体状态对齐：主表还挂着错误提示时，不能把抽屉说成最新。
    if (dashboard.error && scopeKey.value === boundScopeKey.value) {
      notLatest.value = true
      error.value = dashboard.error
    } else {
      notLatest.value = false
      error.value = null
    }
  }

  /**
   * 打开 / 换行：必须同时有服务端 selector 与主表响应 window（旧服务端不启用）。
   * 任何旧会话的进行中请求都会被新序号作废；所有抽屉内状态重置为默认。
   */
  async function open_(row: BreakdownRow): Promise<boolean> {
    const env = dashboard.breakdown
    const nextSelector = row.selector
    if (!env?.window || !nextSelector) return false
    if (!(nextSelector.dimension in STATS_DRILL_SPLITS)) return false
    if (nextSelector.dimension !== dashboard.breakdownBy) return false
    const built = buildFilter(dashboard.filters)
    if (built.error) return false
    const base = withAbsoluteWindow(
      { ...built.filter, users: [...dashboard.filters.users] },
      env.window,
    )
    const labelOf = breakdownRowLabelOf(nextSelector.dimension)
    const nextLabel = labelOf ? labelOf(row) : row.key
    const scope = scopeKey.value

    ++requestSeq
    openTicket.value += 1
    open.value = true
    selector.value = {
      dimension: nextSelector.dimension,
      value: nextSelector.value,
    }
    valueLabel.value = nextLabel
    windowSnapshot.value = { ...env.window }
    baseSnapshot.value = base
    filtersSnapshot.value = cloneFilters(dashboard.filters)
    boundScopeKey.value = scope
    splitBy.value = 'user'
    summary.value = null
    rows.value = []
    records.value = null
    recordPage.value = 1
    loading.value = false
    refreshing.value = false
    error.value = null
    consistencyError.value = null
    notLatest.value = false
    rowMissing.value = false

    await fetchCurrent('initial')
    return true
  }

  async function setSplit(value: StatsDrillSplitBy): Promise<void> {
    if (!open.value || !selector.value) return
    if (value === splitBy.value) return
    if (!isAllowedSplit(selector.value.dimension, value)) return
    splitBy.value = value
    recordPage.value = 1
    error.value = null
    consistencyError.value = null
    notLatest.value = false
    await fetchCurrent('switch')
  }

  async function setRecordPage(value: number): Promise<void> {
    if (!open.value || splitBy.value !== 'records') return
    if (loading.value || refreshing.value) return
    const total = records.value?.total ?? 0
    const lastPage = Math.max(1, Math.ceil(total / DRILLDOWN_RECORD_PAGE_SIZE))
    const next = Math.min(lastPage, Math.max(1, Math.trunc(value)))
    if (!Number.isFinite(next) || next === recordPage.value) return
    recordPage.value = next
    error.value = null
    consistencyError.value = null
    notLatest.value = false
    await fetchCurrent('page')
  }

  /**
   * 重试当前范围，不重置已选子视图 / 明细页码；行已消失时先对照当前主表 rows。
   */
  async function retry(): Promise<void> {
    if (!open.value || !selector.value) return
    if (rowMissing.value) {
      const env = dashboard.breakdown
      if (
        env?.window &&
        scopeKey.value === boundScopeKey.value &&
        hasSelector(env.rows, selector.value)
      ) {
        applyWindow(env.window)
        error.value = null
        consistencyError.value = null
        notLatest.value = false
        await fetchCurrent('retry')
      }
      return
    }
    error.value = null
    consistencyError.value = null
    if (notLatest.value) await fetchCurrent('refresh')
    else await fetchCurrent('retry')
  }

  // 用户应用新的主表筛选 / 时间窗 / 分布页签：同一次会话立即关闭，不跨条件刷新。
  watch(scopeKey, () => {
    if (open.value) close()
  })
  watch(
    () => dashboard.section,
    (section) => {
      if (open.value && section !== 'analysis') close()
    },
  )

  // 同范围主表成功刷新（自动轮询 / 手动「刷新数据」）：用新 window 刷新当前视图。
  watch(
    () => dashboard.breakdown,
    (next) => {
      if (!open.value) return
      if (scopeKey.value !== boundScopeKey.value) return
      syncWithMain(next)
    },
  )

  // 主表刷新失败时保留上一次成功数据，但必须标注非最新。
  watch(
    () => dashboard.error,
    (message) => {
      noteMainFailure(message)
    },
  )

  // 身份变化 / 退出：丢弃全部抽屉数据，旧身份的迟到响应不能写回。
  watch(
    () => session.generation,
    () => {
      if (open.value) close()
    },
  )

  return {
    open,
    openTicket,
    selector,
    valueLabel,
    windowSnapshot,
    baseSnapshot,
    filtersSnapshot,
    boundScopeKey,
    splitBy,
    summary,
    rows,
    records,
    recordPage,
    loading,
    refreshing,
    error,
    consistencyError,
    notLatest,
    rowMissing,
    splitOptions,
    openDrill: open_,
    close,
    setSplit,
    setRecordPage,
    retry,
  }
})
