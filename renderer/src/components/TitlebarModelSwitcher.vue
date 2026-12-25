<script setup lang="ts">
import { computed, ref } from 'vue'
import { BookOpen, ChevronDown, Clock3, Cpu, Download, Layers, MessageSquareText, RefreshCw, ScrollText, Timer } from 'lucide-vue-next'
import { NButton, NModal, NSelect, NTag, useMessage } from 'naive-ui'
import AiLogRequestTable from './AiLogRequestTable.vue'
import AiLogResponsePreview from './AiLogResponsePreview.vue'
import { useAppStore } from '@/stores/app'
import { formatTokenCount } from '@/features/ai/tokenCount'
import { formatDuration } from '@/features/ai/logFormatting'
import { toIpcPayload } from '@/utils/ipcPayload'
import type { AiRunRecord } from '@/types/app'

const appStore = useAppStore()
const message = useMessage()
const isFetchingModels = ref(false)
const fetchedModels = ref<Array<{ id: string }>>([])
const logVisible = ref(false)
const LOG_PAGE_SIZE = 30
const visibleLogCount = ref(LOG_PAGE_SIZE)
const exportingRunId = ref<string | null>(null)

async function exportRunLog(run: AiRunRecord, projectTitle: string, taskLabel: string): Promise<void> {
  if (exportingRunId.value) return
  exportingRunId.value = run.id
  try {
    const result = await window.characterArc.exportAiRunLog(toIpcPayload({ run, projectTitle, taskLabel }))
    if (result.canceled) return
    if (!result.success) {
      message.error(result.error || '无法导出这条 AI 调用日志。')
    } else if (result.availability === 'summary-only') {
      message.warning('已导出日志摘要。这条记录缺少可关联的对话或上下文。')
    } else if (result.availability === 'saved-conversation') {
      message.warning('已导出对话和事件。这条记录未保存完整请求上下文。')
    } else {
      message.success('已导出 AI 调用日志。')
    }
  } catch {
    message.error('无法导出这条 AI 调用日志。')
  } finally {
    exportingRunId.value = null
  }
}

const profileOptions = computed(() =>
  appStore.appSettings.aiProfiles.map(p => ({ label: p.name, value: p.id }))
)

const modelOptions = computed(() => {
  if (fetchedModels.value.length > 0) {
    return fetchedModels.value.map(m => ({ label: m.id, value: m.id }))
  }
  const current = appStore.appSettings.model
  return current ? [{ label: current, value: current }] : []
})

const activeProfileId = computed({
  get: () => appStore.appSettings.activeAiProfileId,
  set: (id: string) => appStore.switchAiProfile(id)
})

const activeModel = computed({
  get: () => appStore.appSettings.model,
  set: (model: string) => appStore.updateActiveAiProfileModel(model)
})

const hasProfiles = computed(() => appStore.appSettings.aiProfiles.length > 0)
const aiRunLogs = computed(() => appStore.allAiRuns)
const visibleAiRunLogs = computed(() =>
  aiRunLogs.value.slice(0, visibleLogCount.value).map((run) => {
    const readStats = toolReadStats(run)
    return {
      run,
      taskLabel: formatTaskLabel(run.task, run.clientKey),
      projectTitle: projectTitleFor(run),
      chapterTitle: chapterTitleFor(run),
      startedAt: formatTime(run.startedAt),
      finishedAt: run.finishedAt ? formatTime(run.finishedAt) : '',
      duration: formatDuration(run.durationMs),
      tokenUsage: formatTokenUsage(run),
      exactTokenUsage: formatTokenUsage(run, true),
      readStats
    }
  })
)
const hasMoreAiRunLogs = computed(() => visibleLogCount.value < aiRunLogs.value.length)
const projectTitleById = computed(() => {
  const map = new Map<string, string>()
  for (const project of appStore.projects) {
    map.set(project.id, project.title?.trim() || '未命名项目')
  }
  return map
})
function projectTitleFor(run: AiRunRecord): string {
  if (!run.projectId) return ''
  return projectTitleById.value.get(run.projectId) || '待创建或已删除项目'
}

const statusMeta: Record<AiRunRecord['status'], { label: string; type: 'default' | 'info' | 'success' | 'error' | 'warning' }> = {
  running: { label: '运行中', type: 'info' },
  success: { label: '成功', type: 'success' },
  error: { label: '失败', type: 'error' },
  canceled: { label: '已取消', type: 'warning' }
}

const taskLabelMap: Record<string, string> = {
  'global-assistant': '全局助理',
  'global-assistant-proposal': '写回提案',
  'chapter-assistant': '章节助理',
  'chapter-first-draft': '章节初稿',
  'chapter-memo': '写作备忘',
  'chapter-audit': '章节审计',
  'chapter-repair': '章节修复',
  'chapter-humanize': '章节去 AI 味',
  'chapter-summarize': '章节摘要',
  'chapter-scene-plan': '场景规划',
  'chapter-analysis': '章节分析',
  'chapter-session-note': '写作日志',
  'story-deep-audit': '全书审计',
  'state-backfill': '状态补录',
  'assistant-intent': '意图判断',
  'assistant-action-proposal': '操作建议',
  'worldview-entry': '世界观生成',
  'worldview-enhance': '世界观补充',
  'character-card': '角色生成',
  'character-enhance': '角色补充',
  'relation-enhance': '关系补充',
  'outline-item': '大纲扩写',
  'outline-batch': '分卷补全',
  'outline-chain': '大纲链编',
  'outline-enhance': '大纲补充',
  'ranking-style-analysis': 'AI 扫榜分析',
  'ranking-idea-combinations': '扫榜脑洞生成',
  'reference-deep-analyze': '深度拆书',
  'reference-style-chunk': '风格拆解',
  'reference-style-analysis': '风格分析',
  'style-fingerprint-extract': '风格指纹提取',
  'workflow-documents': '设定导出',
  'plot-thread-detect': '伏笔检测',
  'premise-enhance': '小说简介优化',
  'project-bootstrap': '项目初始化',
  'spiral-seed': '项目核心设计',
  'spiral-expand': '角色关系与大纲扩展',
  'spiral-characters': '深度构建配角',
  'spiral-organizations': '深度构建组织',
  'spiral-relationships': '深度构建关系',
  'spiral-worldview-expand': '深度补充世界观',
  'spiral-outline': '深度构建大纲',
  'spiral-validate': '项目一致性校验',
  'inspiration-pack': '灵感整理',
  'catalog-batch': '图鉴批量生成',
  'catalog-batch:character': '角色批量生成',
  'catalog-batch:organization': '组织批量生成',
  'catalog-batch:relationship': '人物关系批量生成',
  'catalog-batch:membership': '组织成员批量生成',
  'catalog-batch:worldview': '世界观批量生成',
  'catalog-batch:inspiration': '灵感批量生成',
  'cover-generate': '封面生成'
}

async function handleFetchModels(): Promise<void> {
  if (isFetchingModels.value) return
  isFetchingModels.value = true
  try {
    const result = await window.characterArc.fetchModels(toIpcPayload({ ...appStore.appSettings }))
    if (result.success && result.result) {
      fetchedModels.value = result.result
    }
  } catch {
    // silent
  } finally {
    isFetchingModels.value = false
  }
}

function formatTaskLabel(task: string, clientKey?: string): string {
  return (clientKey && taskLabelMap[clientKey]) || taskLabelMap[task] || task
}

function formatTime(value?: string): string {
  if (!value) return '未记录'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
}

function formatTokenUsage(run: AiRunRecord, exact = false): string {
  const total = formatTokenCount(run.usage?.totalTokens, exact)
  const prompt = formatTokenCount(run.usage?.promptTokens, exact)
  const completion = formatTokenCount(run.usage?.completionTokens, exact)
  return [
    total !== '—' ? '总 ' + total + ' tokens' : '',
    prompt !== '—' || completion !== '—' ? '输入 ' + prompt + ' / 输出 ' + completion : ''
  ].filter(Boolean).join(' · ') || '未记录 token'
}

function chapterTitleFor(run: AiRunRecord): string {
  if (!run.chapterId) return ''
  return appStore.chapters.find((chapter) => chapter.id === run.chapterId)?.title ?? ''
}

function toolReadStats(run: AiRunRecord): { reads: number; hits: number } {
  const calls = Array.isArray(run.toolCalls) ? run.toolCalls : []
  const readTools = new Set(['read_project_data', 'read_chapter', 'list_chapters', 'read_chapter_range', 'read_story_state', 'compare_chapters', 'read_staged_changes', 'check_continuity', 'get_writing_statistics'])
  const discoveryTools = new Set(['search_project', 'trace_entity', 'analyze_change_impact'])

  let reads = 0
  let hits = 0

  for (const call of calls) {
    if (!call || call.status !== 'ok') {
      continue
    }

    if (readTools.has(call.tool) || discoveryTools.has(call.tool)) {
      reads += 1
    }

    if (readTools.has(call.tool)) {
      hits += 1
      continue
    }

    if (discoveryTools.has(call.tool)) {
      const rawQuery = typeof call.args.query === 'string' ? call.args.query.trim() : ''
      hits += rawQuery || (Array.isArray(call.args.queries) && call.args.queries.length) ? 1 : 0
    }
  }

  return { reads, hits }
}

function openLogModal(): void {
  visibleLogCount.value = LOG_PAGE_SIZE
  logVisible.value = true
}

function loadMoreAiRunLogs(): void {
  visibleLogCount.value += LOG_PAGE_SIZE
}
</script>

<template>
  <div v-if="hasProfiles" class="titlebar-switcher">
    <span class="switcher-label">模型切换:</span>
    <n-select
      :value="activeProfileId"
      :options="profileOptions"
      size="tiny"
      class="switcher-profile"
      :consistent-menu-width="false"
      @update:value="(v: string) => { activeProfileId = v; fetchedModels = [] }"
    />
    <span class="switcher-sep" />
    <n-select
      :value="activeModel"
      :options="modelOptions"
      size="tiny"
      class="switcher-model"
      filterable
      tag
      :consistent-menu-width="false"
      @update:value="(v: string) => { activeModel = v }"
    />
    <button
      class="switcher-refresh"
      title="刷新模型列表"
      :disabled="isFetchingModels"
      @click="handleFetchModels"
    >
      <RefreshCw :size="13" :class="{ spinning: isFetchingModels }" />
    </button>
    <button
      class="switcher-log"
      title="查看 AI 调用日志"
      @click="openLogModal"
    >
      <ScrollText :size="13" />
      <span>AI调用日志</span>
    </button>
  </div>

  <n-modal
    v-if="logVisible"
    v-model:show="logVisible"
    preset="card"
    class="ai-log-modal"
    :bordered="false"
    :style="{ width: 'min(960px, calc(100vw - 24px))', borderRadius: '12px', overflow: 'hidden' }"
    header-style="padding: 14px 18px; border-bottom: 1px solid var(--arc-border)"
    content-style="padding: 0"
  >
    <template #header>
      <div class="ai-log-modal__summary">
        <ScrollText :size="18" />
        <strong>AI 调用日志</strong>
        <span>共 {{ aiRunLogs.length }} 条记录</span>
      </div>
    </template>

    <div v-if="!aiRunLogs.length" class="ai-log-empty">
      还没有任何 AI 调用日志。
    </div>

    <div v-else class="ai-log-list arc-scrollbar">
      <article
        v-for="item in visibleAiRunLogs"
        :key="item.run.id"
        class="ai-log-card"
      >
        <div class="ai-log-card__head">
          <strong>{{ item.taskLabel }}</strong>
          <n-tag size="small" :type="statusMeta[item.run.status]?.type || 'default'" :bordered="false">
            {{ statusMeta[item.run.status]?.label || item.run.status }}
          </n-tag>
          <span class="ai-log-card__run-id" :title="item.run.id">#{{ item.run.id.slice(-6) }}</span>
          <div class="ai-log-card__actions">
            <span class="ai-log-card__time"><Clock3 :size="13" />开始 {{ item.startedAt }}</span>
            <n-button
              size="tiny"
              secondary
              :loading="exportingRunId === item.run.id"
              :disabled="exportingRunId !== null && exportingRunId !== item.run.id"
              title="导出这条日志及已记录的对话和上下文"
              @click="exportRunLog(item.run, item.projectTitle, item.taskLabel)"
            >
              <template #icon><Download :size="14" /></template>
              导出
            </n-button>
          </div>
        </div>

        <div class="ai-log-card__meta">
          <span><Cpu :size="14" />{{ item.run.provider }} / {{ item.run.model }}</span>
          <span v-if="item.projectTitle || item.chapterTitle">
            <BookOpen :size="14" />{{ [item.projectTitle, item.chapterTitle].filter(Boolean).join(' / ') }}
          </span>
        </div>

        <div v-if="item.run.responsePreview" class="ai-log-card__preview">
          <div class="ai-log-card__section-label"><MessageSquareText :size="14" />响应预览</div>
          <AiLogResponsePreview :content="item.run.responsePreview" />
        </div>

        <div v-if="item.run.error" class="ai-log-card__error">
          <div class="ai-log-card__section-label">错误信息</div>
          <div>{{ item.run.error }}</div>
        </div>

        <div class="ai-log-card__meta">
          <span><Timer :size="14" />耗时 {{ item.duration }}</span>
          <span :title="item.exactTokenUsage"><Layers :size="14" />{{ item.tokenUsage }}</span>
          <span v-if="item.finishedAt" class="ai-log-card__time">结束 {{ item.finishedAt }}</span>
        </div>

        <div class="ai-log-card__foot">
          <AiLogRequestTable v-if="item.run.modelRequests?.length" :requests="item.run.modelRequests" />
          <span>工具读取 {{ item.readStats.reads }} 次 · 命中资料 {{ item.readStats.hits }} 条</span>
          <span v-if="item.run.repairTriggered" class="ai-log-card__repair">已触发结构化修复</span>
        </div>
      </article>

      <button
        v-if="hasMoreAiRunLogs"
        class="ai-log-load-more"
        type="button"
        @click="loadMoreAiRunLogs"
      >
        <ChevronDown :size="15" />
        <span>加载更多（已显示 {{ visibleAiRunLogs.length }} / {{ aiRunLogs.length }}）</span>
      </button>
    </div>
  </n-modal>
</template>

<style scoped>
.titlebar-switcher {
  display: flex;
  align-items: center;
  gap: 6px;
  -webkit-app-region: no-drag;
  app-region: no-drag;
}

.switcher-label {
  color: var(--arc-text-hint);
  font-size: 11px;
  font-weight: 600;
  margin-right: 2px;
  user-select: none;
}

.switcher-profile {
  width: 120px;
}

.switcher-model {
  width: 160px;
}

.switcher-sep {
  width: 1px;
  height: 16px;
  background: var(--arc-border);
  margin: 0 2px;
}

.switcher-refresh {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: 1px solid var(--arc-border);
  border-radius: 6px;
  background: var(--arc-bg-surface);
  color: var(--arc-text-hint);
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s, background 0.15s;
}

.switcher-refresh:hover,
.switcher-log:hover {
  border-color: var(--arc-border-strong);
  color: var(--arc-text-primary);
  background: var(--arc-bg-weak);
}

.switcher-refresh:disabled,
.switcher-log:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.switcher-log {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--arc-border);
  border-radius: 6px;
  background: var(--arc-bg-surface);
  color: var(--arc-text-hint);
  cursor: pointer;
  font-size: 11px;
  font-weight: 600;
  transition: border-color 0.15s, color 0.15s, background 0.15s;
}

.ai-log-modal__summary,
.ai-log-card__head,
.ai-log-card__meta,
.ai-log-card__foot {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 16px;
}

.ai-log-modal__summary {
  gap: 8px;
  color: var(--arc-primary);
}

.ai-log-modal__summary strong {
  color: var(--arc-text-primary);
  font-size: 16px;
}

.ai-log-modal__summary span {
  color: var(--arc-text-secondary);
  font-size: 12px;
  font-weight: 400;
}

.ai-log-empty {
  padding: 48px 16px;
  color: var(--arc-text-secondary);
  text-align: center;
}

.ai-log-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  max-height: min(74vh, 760px, calc(100vh - 96px));
  overflow-y: auto;
  padding: 14px;
  background: var(--arc-bg-body);
}

.ai-log-card {
  --log-accent: color-mix(in srgb, var(--arc-primary) 70%, var(--arc-text-primary));
  padding: 14px 16px;
  border: 1px solid var(--arc-border);
  border-radius: var(--arc-radius-lg);
  background: var(--arc-bg-surface);
  color: var(--arc-text-secondary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.ai-log-card__head {
  gap: 8px;
}

.ai-log-card__actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-left: auto;
}

.ai-log-card__head strong {
  color: var(--arc-text-primary);
  font-size: 15px;
}

.ai-log-card__run-id {
  font-family: Consolas, monospace;
  color: color-mix(in srgb, var(--arc-text-secondary) 70%, var(--arc-text-hint));
}

.ai-log-card__time {
  margin-left: auto;
}

.ai-log-card__meta,
.ai-log-card__foot {
  margin-top: 8px;
}

.ai-log-card__meta span,
.ai-log-card__time,
.ai-log-card__section-label {
  display: flex;
  align-items: center;
  gap: 6px;
}

.ai-log-card svg {
  flex-shrink: 0;
}

.ai-log-card__preview,
.ai-log-card__error {
  margin: 12px 0;
  padding: 10px 14px 12px;
  border-radius: var(--arc-radius-md);
  background: color-mix(in srgb, var(--arc-primary) 3%, var(--arc-bg-weak));
}

.ai-log-card__section-label {
  margin-bottom: 6px;
  color: var(--log-accent);
  font-weight: 600;
}

.ai-log-card__error {
  background: color-mix(in srgb, var(--arc-danger) 7%, var(--arc-bg-surface));
  color: var(--arc-danger);
}

.ai-log-card__error .ai-log-card__section-label {
  color: inherit;
}

.ai-log-card__error > :last-child {
  white-space: pre-wrap;
}

.ai-log-card__foot {
  padding-top: 9px;
  border-top: 1px solid var(--arc-border);
}

.ai-log-card__repair {
  color: var(--arc-warning);
}

.ai-log-load-more {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 36px;
  border: 1px solid var(--arc-border);
  border-radius: 8px;
  background: var(--arc-bg-weak);
  color: var(--arc-text-secondary);
  cursor: pointer;
  font-size: 12px;
  transition: border-color 0.15s, color 0.15s, background 0.15s;
}

.ai-log-load-more:hover {
  border-color: var(--arc-border-strong);
  background: var(--arc-bg-surface);
  color: var(--arc-text-primary);
}

@media (max-width: 600px) {
  .ai-log-list {
    padding: 8px;
  }

  .ai-log-card {
    padding: 12px;
  }

  .ai-log-card__time {
    margin-left: 0;
  }
}

.spinning {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
</style>
