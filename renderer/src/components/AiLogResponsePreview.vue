<script setup lang="ts">
import { computed } from 'vue'
import DOMPurify from 'dompurify'
import { ASSISTANT_MARKDOWN_SANITIZE_OPTIONS, parseAssistantMarkdown } from '@/features/assistant/markdown'

const props = defineProps<{ content: string }>()
const html = computed(() => DOMPurify.sanitize(
  parseAssistantMarkdown(props.content),
  ASSISTANT_MARKDOWN_SANITIZE_OPTIONS
))

function openLink(event: MouseEvent): void {
  const link = event.target instanceof Element ? event.target.closest('a') : null
  if (!link) return
  event.preventDefault()
  const href = link.getAttribute('href')
  if (href && /^https?:\/\//i.test(href)) {
    void window.characterArc.openExternalUrl(href)
  }
}
</script>

<template>
  <div class="response-markdown" @click="openLink" v-html="html" />
</template>

<style scoped>
.response-markdown {
  color: var(--arc-text-primary);
  font-size: 13px;
  line-height: 1.75;
  overflow-wrap: anywhere;
  user-select: text;
}

.response-markdown :deep(:is(p, ul, ol, blockquote, pre, table, hr)) {
  margin: 0.6em 0;
}

.response-markdown :deep(:is(h1, h2, h3, h4, h5, h6)) {
  margin: 0.8em 0 0.3em;
  font-size: 1.05em;
  line-height: 1.5;
}

.response-markdown :deep(h1) { font-size: 1.3em; }
.response-markdown :deep(h2) { font-size: 1.2em; }
.response-markdown :deep(h3) { font-size: 1.1em; }

.response-markdown :deep(:is(ul, ol)) {
  padding-left: 1.6em;
}

.response-markdown :deep(li > :is(ul, ol, p)) {
  margin: 0.2em 0;
}

.response-markdown :deep(blockquote) {
  padding-left: 10px;
  border-left: 3px solid var(--arc-border-strong);
  color: var(--arc-text-secondary);
}

.response-markdown :deep(a) {
  color: var(--log-accent);
  text-underline-offset: 3px;
}

.response-markdown :deep(code) {
  font: 0.95em/1.6 Consolas, monospace;
}

.response-markdown :deep(:not(pre) > code),
.response-markdown :deep(pre) {
  padding: 2px 5px;
  border-radius: var(--arc-radius-sm);
  background: var(--arc-bg-surface);
}

.response-markdown :deep(pre) {
  padding: 8px 10px;
  overflow-x: auto;
}

.response-markdown :deep(table) {
  display: block;
  overflow-x: auto;
  border-collapse: collapse;
}

.response-markdown :deep(:is(th, td)) {
  padding: 4px 8px;
  border: 1px solid var(--arc-border-strong);
  white-space: nowrap;
}

.response-markdown :deep(th) {
  background: var(--arc-bg-surface);
}

.response-markdown :deep(hr) {
  border: 0;
  border-top: 1px solid var(--arc-border-strong);
}

.response-markdown > :deep(:first-child) { margin-top: 0; }
.response-markdown > :deep(:last-child) { margin-bottom: 0; }
</style>
