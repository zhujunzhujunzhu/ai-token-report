<script setup lang="ts">
/**
 * 用量分布行下钻抽屉的外壳：只负责标题 / 宽度与关闭事件，正文在
 * `DrilldownPanel.vue`。仅 AnalysisView 挂载；不提升到 StatsLayout。
 */
import { ElDrawer } from 'element-plus'
import { computed } from 'vue'
import { useDrilldownStore } from '../stores/drilldown.js'
import { drillTitleFor } from '../types/portal.js'
import DrilldownPanel from './DrilldownPanel.vue'

const drill = useDrilldownStore()
const title = computed(() =>
  drill.selector
    ? drillTitleFor(drill.selector.dimension, drill.valueLabel)
    : '用量下钻',
)
</script>

<template>
  <el-drawer
    :model-value="drill.open"
    :title="title"
    size="min(920px, 100vw)"
    destroy-on-close
    @close="drill.close()"
  >
    <DrilldownPanel v-if="drill.open" :key="drill.openTicket" />
  </el-drawer>
</template>
