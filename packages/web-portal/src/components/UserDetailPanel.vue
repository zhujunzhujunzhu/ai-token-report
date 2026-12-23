<script setup lang="ts">
/**
 * 人员详情抽屉使用独立请求序号，关窗或切换成员后不接受旧响应。
 *
 * ★ 分布维度与分析页共用 `BREAKDOWN_TABS`：同一个人的用量也要能按项目、
 *   厂商、来源等维度查看，不在抽屉里另造一套「只能看厂商 / 模型」的简化版。
 * ★ 切换维度只重取分布表（见 store 的 `setDetailBreakdown`），概览与趋势不重画。
 */
import { ElAlert, ElDrawer, ElSkeleton, ElTabPane, ElTabs } from 'element-plus'
import { computed } from 'vue'
import { useDashboardStore } from '../stores/dashboard.js'
import {
  BREAKDOWN_TABS,
  breakdownColumnLabel,
  breakdownRowLabelOf,
  userLabel,
  type BreakdownTab,
} from '../types/portal.js'
import { formatBucket, formatCount } from '../utils/format.js'
import MetricCardGrid from './MetricCardGrid.vue'
import TrendChart from './TrendChart.vue'
import BreakdownTable from './BreakdownTable.vue'
const dashboard = useDashboardStore()
const detail = computed(() => dashboard.detail)
const breakdownDimensionLabel = computed(() =>
  detail.value ? breakdownColumnLabel(detail.value.breakdownBy) : '维度',
)
const breakdownRowLabel = computed(() =>
  detail.value ? breakdownRowLabelOf(detail.value.breakdownBy) : undefined,
)
function changeDetailBreakdown(value: string | number): void {
  void dashboard.setDetailBreakdown(value as BreakdownTab)
}
</script>
<template>
  <el-drawer
    :model-value="!!detail"
    :title="detail ? (detail.label ?? userLabel(detail.userId)) + ' · 用量详情' : '用量详情'"
    size="min(920px, 100vw)"
    destroy-on-close
    @close="dashboard.closeUser()"
  >
    <div v-if="detail" class="page-stack">
      <el-skeleton v-if="dashboard.detailLoading" :rows="8" animated />
      <el-alert
        v-if="dashboard.detailError"
        :title="dashboard.detailError"
        :description="detail.overview ? '当前展示上一次成功获取的数据，稍后自动重试。' : undefined"
        type="error"
        :closable="false"
        show-icon
      />
      <template v-if="!dashboard.detailLoading && detail.overview">
        <p class="muted">
          {{ detail.overview?.range.label }} · 继承当前时间与筛选条件
        </p>
        <MetricCardGrid :overview="detail.overview" />
        <TrendChart
          :labels="
            (detail.series?.points ?? []).map((p) =>
              formatBucket(p.bucket, detail?.series?.bucket ?? 'day'),
            )
          "
          :values="(detail.series?.points ?? []).map((p) => p.totalTokens)"
          :total="
            detail.overview ? formatCount(detail.overview.totalTokens) : '—'
          "
          hint="计费总量趋势"
          metric-label="计费总量"
        />
        <h2>用量分布</h2>
        <el-tabs
          :model-value="detail.breakdownBy"
          @update:model-value="changeDetailBreakdown"
        >
          <el-tab-pane
            v-for="tab in BREAKDOWN_TABS"
            :key="tab.value"
            :name="tab.value"
            :label="tab.label"
          />
        </el-tabs>
        <!--
          ★ 只在「切换维度」时换骨架屏：后台轮询刷新同一维度时保留旧表，
            否则每 5 秒一次刷新都会闪一下。
        -->
        <el-skeleton v-if="dashboard.detailBreakdownLoading" :rows="5" animated />
        <BreakdownTable
          v-else
          :rows="detail.breakdown"
          :dimension-label="breakdownDimensionLabel"
          :label-of="breakdownRowLabel"
        />
      </template>
    </div>
  </el-drawer>
</template>
