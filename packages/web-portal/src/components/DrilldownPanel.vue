<script setup lang="ts">
/**
 * 用量下钻抽屉的正文：条件区、汇总、子视图与加载 / 空 / 错误状态。
 *
 * ★ 与 `el-drawer` 外壳分开，SSR verify 可以直接渲染正文（drawer 的
 *   Teleport / Transition 不一定把内容留在顶层字符串里）。
 * ★ 所有数值均为服务端结果，只沿用现有格式化与费用三态；不重新计算。
 * ★ 子视图表格 `:key="drill.splitBy"`：切子视图重挂载以清空本地搜索 / 页码 /
 *   排序（PRD D-02/D-03）；同范围后台刷新 split 不变，搜索 / 有效页码保留。
 */
import {
  ElAlert,
  ElButton,
  ElEmpty,
  ElSkeleton,
  ElTabPane,
  ElTabs,
} from 'element-plus'
import { computed } from 'vue'
import type { StatsDrillSplitBy } from '@ai-token-report/shared'
import { DRILLDOWN_RECORD_PAGE_SIZE } from '../api/portal.js'
import { useDashboardStore } from '../stores/dashboard.js'
import { useDrilldownStore } from '../stores/drilldown.js'
import {
  drillSplitRowLabelOf,
  sourceLabel,
  userLabel,
} from '../types/portal.js'
import { formatCount, formatPercent } from '../utils/format.js'
import { COST_LABEL, UNPRICED_TEXT, costText, unpricedText } from '../utils/cost.js'
import BreakdownTable from './BreakdownTable.vue'
import RecordsTable from './RecordsTable.vue'

const drill = useDrilldownStore()
const dashboard = useDashboardStore()

const summary = computed(() => drill.summary)
const options = computed(() => drill.splitOptions)
const splitColumnLabel = computed(
  () =>
    options.value.find((option) => option.value === drill.splitBy)?.columnLabel ??
    '维度',
)
const splitRowLabel = computed(() => {
  const split = drill.splitBy
  return split === 'records' ? undefined : drillSplitRowLabelOf(split)
})

/** 条件区：只读展示主表时间窗人话标签与**已生效且非空**的筛选，不展示数据范围。 */
const conditions = computed<{ label: string; value: string }[]>(() => {
  const filters = drill.filtersSnapshot
  if (!filters) return []
  const list: { label: string; value: string }[] = []
  if (filters.groups.length) {
    const names = filters.groups.map((id) => {
      const group = dashboard.groupOptions.find((item) => item.group_id === id)
      if (!group) return '未知分组'
      return group.status === 'active' ? group.name : `${group.name}（已停用）`
    })
    list.push({ label: '分组', value: names.join('、') })
  }
  if (filters.users.length) {
    const names = filters.users.map(
      (key) =>
        dashboard.userOptions.find((option) => option.key === key)?.label ??
        userLabel(key),
    )
    list.push({ label: '人员', value: names.join('、') })
  }
  if (filters.providers.length) {
    // ★ 标明是顶部筛选输入（子串），与抽屉标题里的精确固定条件不是一回事。
    list.push({ label: '厂商筛选', value: filters.providers.join('、') })
  }
  if (filters.model) list.push({ label: '模型筛选', value: filters.model })
  if (filters.sources.length) {
    list.push({ label: '来源', value: filters.sources.map(sourceLabel).join('、') })
  }
  return list
})

function onSplitChange(value: string | number): void {
  void drill.setSplit(value as StatsDrillSplitBy)
}
function onRecordPage(value: number): void {
  void drill.setRecordPage(value)
}
</script>

<template>
  <div class="drill-panel" :aria-busy="drill.loading || drill.refreshing">
    <div class="drill-conditions" data-testid="drill-conditions">
      <span
        ><strong>时间窗：</strong>{{ drill.windowSnapshot?.label ?? '—' }}</span
      >
      <template v-if="conditions.length">
        <span><strong>已生效筛选：</strong></span>
        <span v-for="item in conditions" :key="item.label"
          ><strong>{{ item.label }}：</strong>{{ item.value }}</span
        >
      </template>
    </div>

    <template v-if="drill.rowMissing">
      <el-empty description="当前条件下该行已无数据" :image-size="72">
        <el-button @click="drill.retry()">重试</el-button>
      </el-empty>
    </template>
    <template v-else>
      <el-skeleton v-if="!summary && drill.loading" :rows="2" animated />
      <div v-else-if="summary" class="drill-summary" aria-label="本次下钻汇总">
        <div class="drill-summary-item">
          <span class="drill-summary-label">计费总量</span>
          <strong class="drill-summary-value tabular">{{
            formatCount(summary.totalTokens)
          }}</strong>
        </div>
        <div class="drill-summary-item">
          <span class="drill-summary-label">未缓存输入</span>
          <strong class="drill-summary-value tabular">{{
            formatCount(summary.inputTokens)
          }}</strong>
        </div>
        <div class="drill-summary-item">
          <span class="drill-summary-label">输出</span>
          <strong class="drill-summary-value tabular">{{
            formatCount(summary.outputTokens)
          }}</strong>
        </div>
        <div class="drill-summary-item">
          <span class="drill-summary-label">缓存读</span>
          <strong class="drill-summary-value tabular">{{
            formatCount(summary.cacheReadTokens)
          }}</strong>
        </div>
        <div class="drill-summary-item">
          <span class="drill-summary-label">缓存写入</span>
          <strong class="drill-summary-value tabular">{{
            formatCount(summary.cacheWriteTokens)
          }}</strong>
        </div>
        <div class="drill-summary-item">
          <span class="drill-summary-label">调用次数</span>
          <strong class="drill-summary-value tabular">{{
            formatCount(summary.calls)
          }}</strong>
        </div>
        <div class="drill-summary-item">
          <span class="drill-summary-label">缓存命中率</span>
          <strong class="drill-summary-value tabular">{{
            formatPercent(summary.cacheHitRate)
          }}</strong>
        </div>
        <!-- 费用列只在服务端下发 cost 时出现；未计价 ≠ 0，多币种由 costText 拼接。 -->
        <div v-if="summary.cost" class="drill-summary-item">
          <span class="drill-summary-label">{{ COST_LABEL }}</span>
          <strong class="drill-summary-value tabular">{{
            costText(summary.cost) ?? UNPRICED_TEXT
          }}</strong>
          <span v-if="unpricedText(summary.cost)" class="drill-summary-note">{{
            unpricedText(summary.cost)
          }}</span>
        </div>
      </div>

      <el-tabs
        v-if="drill.selector"
        :model-value="drill.splitBy"
        @update:model-value="onSplitChange"
      >
        <el-tab-pane
          v-for="option in options"
          :key="option.value"
          :name="option.value"
          :label="option.label"
        />
      </el-tabs>

      <div v-if="drill.notLatest" class="drill-stale">
        <el-alert
          title="当前展示的是上一次成功获取的数据（非最新）"
          :description="drill.error ?? undefined"
          type="warning"
          :closable="false"
          show-icon
        />
        <div class="drill-alert-actions">
          <el-button size="small" @click="drill.retry()">重试</el-button>
        </div>
      </div>

      <template v-if="drill.error && !drill.notLatest">
        <el-alert
          :title="drill.error"
          type="error"
          :closable="false"
          show-icon
        />
        <div class="drill-alert-actions">
          <el-button size="small" @click="drill.retry()">重试</el-button>
        </div>
      </template>
      <template v-else-if="drill.consistencyError">
        <el-alert
          title="服务端返回的数据不一致"
          :description="drill.consistencyError"
          type="error"
          :closable="false"
          show-icon
        />
        <div class="drill-alert-actions">
          <el-button size="small" @click="drill.retry()">重试</el-button>
        </div>
      </template>
      <el-skeleton v-else-if="drill.loading" :rows="5" animated />
      <template v-else-if="drill.splitBy === 'records'">
        <RecordsTable
          v-if="drill.records"
          :rows="drill.records.rows"
          :total="drill.records.total"
          :page="drill.recordPage"
          :page-size="DRILLDOWN_RECORD_PAGE_SIZE"
          :loading="drill.loading || drill.refreshing"
          :groups="dashboard.groupOptions"
          show-project
          @page="onRecordPage"
        />
        <el-empty v-else description="暂无调用明细" />
      </template>
      <template v-else>
        <BreakdownTable
          :key="drill.splitBy"
          :rows="drill.rows"
          :dimension-label="splitColumnLabel"
          :label-of="splitRowLabel"
        />
      </template>
      <p v-if="drill.refreshing" class="drill-refreshing" role="status">
        正在刷新…
      </p>
    </template>
  </div>
</template>
