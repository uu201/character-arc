<script setup lang="ts">
import { ChevronRight } from 'lucide-vue-next'
import type { AiModelRequestTrace } from '@shared/ai-model-request'
import { formatDuration, formatFinishReason } from '@/features/ai/logFormatting'
import { formatTokenCount } from '@/features/ai/tokenCount'

defineProps<{ requests: AiModelRequestTrace[] }>()

const phases = {
  initial: '首轮请求',
  'tool-continuation': '工具续接',
  'staging-recovery': '暂存补齐',
  'final-synthesis': '最终汇总'
} as const
const statuses = { ok: '成功', error: '失败', canceled: '已取消' } as const
const tokenFields = [
  { key: 'inputTokens', label: '输入' },
  { key: 'cacheReadTokens', label: '缓存读取' },
  { key: 'cacheWriteTokens', label: '缓存写入' },
  { key: 'outputTokens', label: '输出' }
] as const
</script>

<template>
  <details class="ai-log-requests">
    <summary><ChevronRight :size="14" />模型请求 {{ requests.length }} 次</summary>
    <table aria-label="模型请求明细">
      <thead>
        <tr>
          <th scope="col">请求阶段</th>
          <th scope="col">状态</th>
          <th scope="col">结束原因</th>
          <th v-for="field in tokenFields" :key="field.key" scope="col" class="number">{{ field.label }}</th>
          <th scope="col" class="number">耗时</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(request, index) in requests" :key="index" class="ai-log-request">
          <th scope="row" :title="`模型步骤 ${request.step}`">
            <span class="sequence">{{ index + 1 }}</span>{{ phases[request.phase] }}
            <small v-if="request.toolCount != null" class="request-size">
              系统 {{ request.systemChars }} 字符 · {{ request.toolCount }} 个工具定义 {{ request.toolSchemaChars }} 字符 · 结果 {{ request.toolResultChars }} 字符
            </small>
          </th>
          <td class="request-status" :class="request.status" :title="request.httpStatus ? `HTTP ${request.httpStatus}` : undefined">
            {{ statuses[request.status] }}
            <span v-if="request.httpStatus && request.httpStatus !== 200">HTTP {{ request.httpStatus }}</span>
          </td>
          <td class="finish-reason" :title="request.finishReason">
            <span>{{ formatFinishReason(request.finishReason) }}</span>
          </td>
          <td
            v-for="field in tokenFields"
            :key="field.key"
            class="number tokens"
            :title="formatTokenCount(request[field.key], true)"
          >
            <span>{{ field.label }}</span>{{ formatTokenCount(request[field.key]) }}
          </td>
          <td class="number duration">{{ formatDuration(request.durationMs) }}</td>
        </tr>
      </tbody>
    </table>
  </details>
</template>

<style scoped>
.ai-log-requests {
  min-width: 0;
}

.ai-log-requests[open] {
  flex-basis: 100%;
  container: log-requests / inline-size;
}

summary {
  display: flex;
  align-items: center;
  gap: 3px;
  width: fit-content;
  color: var(--log-accent);
  cursor: pointer;
  font-weight: 600;
}

summary:hover {
  text-decoration: underline;
}

details[open] summary svg {
  transform: rotate(90deg);
}

table {
  width: 100%;
  margin: 8px 0 2px;
  border-spacing: 0;
  text-align: left;
  font-variant-numeric: tabular-nums;
}

th, td {
  padding: 7px 8px;
  font-weight: 400;
}

thead {
  background: var(--arc-bg-body);
}

thead th:first-child {
  width: 100%;
}

th, .request-status, .finish-reason, .number {
  white-space: nowrap;
}

tbody :is(th, td) {
  border-bottom: 1px solid var(--arc-border);
}

tbody th, .duration {
  font-weight: 600;
  color: var(--arc-text-primary);
}

.request-size {
  display: block;
  white-space: normal;
  font-weight: 400;
  line-height: 1.5;
  opacity: .8;
}

.sequence {
  margin-right: 8px;
  font-weight: 400;
  color: var(--arc-text-secondary);
}

.ok { color: var(--arc-success); }
.error { color: var(--arc-danger); }
.canceled { color: var(--arc-warning); }
.number { text-align: right; }
.tokens span { display: none; }

.request-status span,
.finish-reason span {
  display: block;
}

.finish-reason span {
  max-width: 10em;
  overflow: hidden;
  text-overflow: ellipsis;
}

@container log-requests (width < 640px) {
  table, tbody {
    display: block;
  }

  thead {
    display: none;
  }

  .ai-log-request {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    align-items: center;
    gap: 6px 4px;
    padding: 9px 0;
    border-top: 1px solid var(--arc-border);
  }

  tbody :is(th, td) {
    padding: 0;
    border: none;
  }

  tbody th {
    grid-column: 1 / 4;
  }

  .request-status, .finish-reason {
    grid-column: span 2;
  }

  .duration {
    grid-area: 1 / 4;
    align-self: start;
  }

  .tokens {
    text-align: left;
    color: var(--arc-text-primary);
  }

  .tokens span {
    display: block;
    color: var(--arc-text-secondary);
  }
}
</style>
