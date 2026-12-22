<script setup lang="ts">
import { computed, reactive } from 'vue'
import { ArrowRight, Check } from 'lucide-vue-next'
import type { SkillUserInputRequest } from '@shared/assistant-runtime'

const props = defineProps<{
  request: SkillUserInputRequest
  answers?: Record<string, string>
  disabled: boolean
}>()
const emit = defineEmits<{ (e: 'submit', answers: Record<string, string>): void }>()
const choices = reactive<Record<string, number>>({})
const custom = reactive<Record<string, string>>({})
const responses = computed(() => Object.fromEntries(props.request.questions.map((question) => [
  question.id,
  choices[question.id] >= 0
    ? question.options[choices[question.id]]?.label ?? ''
    : (custom[question.id] ?? '').trim()
])))
const canSubmit = computed(() => !props.disabled && !props.answers && Object.values(responses.value).every(Boolean))
</script>

<template>
  <section class="input-card" :aria-labelledby="`input-${request.id}`">
    <header class="card-header">
      <h4 :id="`input-${request.id}`">{{ request.step }}</h4>
      <span class="card-status" role="status">
        <Check v-if="answers" :size="13" aria-hidden="true" />
        {{ answers ? '已记录你的选择' : disabled ? '未提交' : '待确认' }}
      </span>
    </header>
    <form @submit.prevent="canSubmit && emit('submit', responses)">
      <fieldset v-for="question in request.questions" :key="question.id" :disabled="disabled || Boolean(answers)">
        <legend>{{ question.question }}</legend>
        <p v-if="answers" class="answer-copy">{{ answers[question.id] }}</p>
        <div v-else class="choices">
          <label v-for="(option, index) in question.options" :key="index" class="option">
            <input v-model="choices[question.id]" type="radio" :name="`${request.id}-${question.id}`" :value="index" />
            <span class="option-copy">
              <span class="option-label">{{ option.label }}</span>
              <small v-if="option.description">{{ option.description }}</small>
            </span>
          </label>
          <label v-if="question.options.length" class="option">
            <input v-model="choices[question.id]" type="radio" :name="`${request.id}-${question.id}`" :value="-1" />
            <span class="option-copy">自定义回答</span>
          </label>
          <textarea v-if="!question.options.length || choices[question.id] === -1" v-model="custom[question.id]"
            :aria-label="question.question" rows="3" maxlength="4000" placeholder="输入你的回答" />
        </div>
      </fieldset>
      <footer v-if="!answers && !disabled">
        <button type="submit" :disabled="!canSubmit">确认并继续<ArrowRight :size="14" aria-hidden="true" /></button>
      </footer>
    </form>
  </section>
</template>

<style scoped>
.input-card {
  --card-border: var(--assistant-border, var(--arc-border));
  --card-muted: var(--assistant-subtle, var(--arc-bg-weak));
  box-sizing: border-box;
  inline-size: min(100%, 42rem);
  container-type: inline-size;
  margin: 12px 0 4px;
  padding: 14px 16px;
  border: 1px solid var(--card-border);
  border-radius: 12px;
  background: var(--arc-bg-surface);
}
.card-header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px 12px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
h4 { margin: 0; min-width: 0; color: var(--arc-text-primary); font-size: 14px; font-weight: 650; line-height: 1.45; overflow-wrap: anywhere; }
.card-status { display: inline-flex; align-items: center; gap: 4px; color: var(--arc-text-secondary); font-size: 11px; }
fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
fieldset + fieldset { margin-top: 14px; }
legend { max-width: 100%; margin-bottom: 8px; padding: 0; color: var(--arc-text-secondary); font-size: 13px; line-height: 1.55; overflow-wrap: anywhere; }
.choices { display: grid; gap: 3px; }
.option {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  gap: 9px;
  box-sizing: border-box;
  min-height: 38px;
  padding: 8px 9px;
  border: 1px solid transparent;
  border-radius: 7px;
  color: var(--arc-text-primary);
  font-size: 13px;
  line-height: 1.5;
  cursor: pointer;
}
fieldset:enabled .option:hover { background: var(--card-muted); }
fieldset .option:has(input:checked) {
  border-color: var(--card-border);
  background: var(--assistant-hover, var(--arc-bg-surface-hover));
}
.option:has(input:focus-visible), textarea:focus-visible, button:focus-visible {
  outline: 2px solid var(--arc-text-secondary);
  outline-offset: 2px;
}
.option input { width: 14px; height: 14px; margin: 3px 0 0; accent-color: var(--arc-text-primary); }
.option-copy { min-width: 0; overflow-wrap: anywhere; }
.option-label { font-weight: 550; }
.option-copy small { display: block; margin-top: 2px; color: var(--arc-text-secondary); font-size: 12px; line-height: 1.5; }
fieldset:disabled .option { cursor: default; opacity: .65; }
textarea {
  box-sizing: border-box;
  width: 100%;
  margin-top: 4px;
  padding: 8px 10px;
  resize: vertical;
  border: 1px solid var(--card-border);
  border-radius: 8px;
  background: var(--arc-bg-surface);
  color: var(--arc-text-primary);
  font: inherit;
  font-size: 13px;
  line-height: 1.55;
}
.answer-copy {
  margin: 0;
  padding: 7px 10px;
  border-radius: 7px;
  background: var(--card-muted);
  color: var(--arc-text-primary);
  font-size: 13px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
footer { display: flex; justify-content: flex-end; margin-top: 10px; }
button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 34px;
  padding: 7px 10px;
  border: 0;
  border-radius: 7px;
  background: var(--assistant-action-bg, var(--arc-text-primary));
  color: var(--assistant-action-fg, var(--arc-bg-surface));
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
button:hover:enabled { opacity: .86; }
button:disabled { background: var(--card-muted); color: var(--arc-text-secondary); cursor: not-allowed; }
@container (max-width: 260px) {
  footer button { width: 100%; }
}
</style>
