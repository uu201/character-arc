<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { EyeOff, Moon, Sun } from 'lucide-vue-next'
import { createDiscreteApi, NButton, NConfigProvider, NDialogProvider, NGlobalStyle, NMessageProvider, darkTheme } from 'naive-ui'
import { useAppStore } from '@/stores/app'
import { createNaiveThemeOverrides, getDarkModePreset } from '@/theme/presets'
import { DATABASE_ROLLBACK_RELOAD_FLAG } from '@/features/settings/databaseRollback'
import ProjectCenter from '@/pages/ProjectCenter.vue'
import TitlebarModelSwitcher from '@/components/TitlebarModelSwitcher.vue'
import TitlebarAiTaskCenter from '@/components/TitlebarAiTaskCenter.vue'

const ProjectWizardPage = defineAsyncComponent(() => import('@/pages/ProjectWizardPage.vue'))
const ContinuationImportPage = defineAsyncComponent(() => import('@/pages/ContinuationImportPage.vue'))
const WorkbenchPage = defineAsyncComponent(() => import('@/pages/WorkbenchPage.vue'))
const ChapterStudioPage = defineAsyncComponent(() => import('@/pages/ChapterStudioPage.vue'))
const DeconstructionLibraryPage = defineAsyncComponent(() => import('@/pages/DeconstructionLibraryPage.vue'))
const SkillsPage = defineAsyncComponent(() => import('@/pages/SkillsPage.vue'))
const CoverWorkbenchPage = defineAsyncComponent(() => import('@/pages/CoverWorkbenchPage.vue'))
const FanqieTrendsPage = defineAsyncComponent(() => import('@/pages/FanqieTrendsPage.vue'))

// 全局应用状态
const appStore = useAppStore()
// 当前运行平台（win32 / darwin / linux），用于适配标题栏高度
const platform = window.characterArc?.platform ?? 'unknown'
const appName = '弧光'
const appVersion = window.characterArc?.version ?? ''
const bossKeyRegistered = ref(true)
const bossKeyTitle = computed(() => {
  const shortcut = platform === 'darwin' ? 'Command+Shift+H' : 'Ctrl+Shift+H'
  return bossKeyRegistered.value
    ? `老板键（${shortcut}）`
    : `老板键（${shortcut} 被占用，仅应用内可用）`
})
const { message } = createDiscreteApi(['message'])
let themeTransitionFrame: number | null = null

// 根据当前选中主题生成 Naive UI 主题覆盖变量
const themeOverrides = computed(() =>
  createNaiveThemeOverrides(
    appStore.theme,
    appStore.appSettings.darkMode,
    appStore.appSettings.darkModeStyle
  )
)
// 深色模式时启用 Naive UI 官方 darkTheme
const naiveTheme = computed(() => appStore.appSettings.darkMode ? darkTheme : null)

// 应用级 CSS 自定义变量集合，供全局样式引用
const appStyleVars = computed(() => {
  const dark = appStore.appSettings.darkMode
  const darkPreset = getDarkModePreset(appStore.appSettings.darkModeStyle)
  const primary = dark ? appStore.currentTheme.darkPrimary : appStore.currentTheme.primary
  const primaryHover = dark ? appStore.currentTheme.darkPrimaryHover : appStore.currentTheme.primaryHover
  const primaryPressed = dark ? appStore.currentTheme.darkPrimaryPressed : appStore.currentTheme.primaryPressed
  return {
    '--arc-bg-body': dark ? darkPreset.bgBody : '#f8f8f9',
    '--arc-bg-weak': dark ? darkPreset.bgWeak : '#fafafb',
    '--arc-bg-surface': dark ? darkPreset.bgSurface : '#ffffff',
    '--arc-bg-surface-hover': dark ? darkPreset.bgSurfaceHover : '#eef0f3',
    '--arc-bg-sidebar': dark ? darkPreset.bgSidebar : '#ececef',
    '--arc-sidebar-border': dark ? darkPreset.sidebarBorder : '#dcdce0',
    '--arc-text-primary': dark ? darkPreset.textPrimary : '#18181b',
    '--arc-text-secondary': dark ? darkPreset.textSecondary : '#52525b',
    '--arc-text-hint': dark ? darkPreset.textHint : '#a1a1aa',
    '--arc-primary': primary,
    '--arc-primary-hover': primaryHover,
    '--arc-primary-pressed': primaryPressed,
    '--arc-primary-soft': dark
      ? `color-mix(in srgb, ${primary} 18%, ${darkPreset.primarySoftBase})`
      : appStore.currentTheme.softBackground,
    '--arc-border': dark ? darkPreset.border : '#e4e4e7',
    '--arc-border-strong': dark ? darkPreset.borderStrong : '#d4d4d8',
    '--arc-shadow-sm': dark ? darkPreset.shadowSm : '0 1px 3px rgba(0, 0, 0, 0.06)',
    '--arc-shadow-md': dark ? darkPreset.shadowMd : '0 2px 8px rgba(0, 0, 0, 0.07)',
    '--arc-shadow-lg': dark ? darkPreset.shadowLg : '0 4px 16px rgba(0, 0, 0, 0.09)',
    '--arc-bg-mix': dark ? darkPreset.bgMix : '#ffffff',
    '--arc-glass-04': dark ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.02)',
    '--arc-glass-06': dark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.03)',
    '--arc-glass-08': dark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.04)',
    '--arc-glass-10': dark ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.05)',
    '--arc-glass-12': dark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.06)',
    '--arc-success': dark ? '#49c98a' : '#15803d',
    '--arc-warning': dark ? '#dda94f' : '#a16207',
    '--arc-danger': dark ? '#ec7272' : '#dc2626',
    '--arc-selection-bg': dark ? `color-mix(in srgb, ${primary} 48%, ${darkPreset.bgBody})` : '#b4d5fe',
    '--arc-selection-text': dark ? darkPreset.textPrimary : '#1c1917',
    '--arc-caret-color': primary,
    '--arc-radius-sm': '4px',
    '--arc-radius-md': '6px',
    '--arc-radius-lg': '10px',
    '--arc-titlebar-height': '0px',
    '--arc-window-controls-width': '0px'
  }
})

// 监听 UI 缩放比例变化，限制在 0.75~1.75 倍之间并同步给 Electron 窗口
watch(
  () => appStore.appSettings.uiScale,
  async (factor) => {
    const nextFactor = Number.isFinite(factor) ? Math.min(1.75, Math.max(0.75, factor)) : 1
    await window.characterArc.setZoomFactor(nextFactor)
  },
  { immediate: true }
)

// 将 CSS 变量同步到 :root，使 Naive UI 弹出层（portal 渲染到 body）也能继承正确的深色值
watch(
  appStyleVars,
  (vars) => {
    for (const [key, value] of Object.entries(vars)) {
      document.documentElement.style.setProperty(key, value)
    }
    if (platform === 'win32') {
      void window.characterArc.setTitleBarOverlay({
        color: vars['--arc-bg-body'],
        symbolColor: vars['--arc-text-secondary']
      })
    }
  },
  { immediate: true }
)

// 将 dark-mode class 同步到 <html>，使 teleport 到 body 的弹窗（NModal 等）也能命中暗黑样式
watch(
  () => appStore.appSettings.darkMode,
  (dark) => {
    document.documentElement.classList.toggle('dark-mode', dark)
  },
  { immediate: true }
)

function shouldShowManualSaveToast(): boolean {
  return appStore.currentView === 'chapter-studio' || appStore.activePanel === 'chapters'
}

async function toggleBossKey(): Promise<void> {
  try {
    const result = await window.characterArc.toggleBossKey()
    if (!result.success) message.error(result.error || '窗口隐藏失败')
  } catch {
    message.error('窗口隐藏失败，请重试')
  }
}

function toggleDarkMode(): void {
  const root = document.documentElement
  root.classList.add('theme-switching')
  if (themeTransitionFrame !== null) {
    window.cancelAnimationFrame(themeTransitionFrame)
  }
  appStore.updateAppSetting('darkMode', !appStore.appSettings.darkMode, { flushWorkspace: false })
  themeTransitionFrame = window.requestAnimationFrame(() => {
    themeTransitionFrame = window.requestAnimationFrame(() => {
      root.classList.remove('theme-switching')
      themeTransitionFrame = null
    })
  })
}

// Ctrl+S 全局保存快捷键
async function handleGlobalKeydown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') {
    e.preventDefault()
    await appStore.persistWorkspace()
    if (appStore.persistenceError) {
      if (shouldShowManualSaveToast()) {
        message.error(appStore.persistenceError)
      }
      return
    }
    if (shouldShowManualSaveToast()) {
      message.success('当前章节已保存')
    }
  }
}

function handleBeforeUnload() {
  if (window.sessionStorage.getItem(DATABASE_ROLLBACK_RELOAD_FLAG) === '1') {
    window.sessionStorage.removeItem(DATABASE_ROLLBACK_RELOAD_FLAG)
    return
  }
  appStore.flushWorkspaceSync()
}

onMounted(() => {
  void window.characterArc.getBossKeyStatus().then((status) => {
    bossKeyRegistered.value = status.registered
  }).catch(() => {
    bossKeyRegistered.value = false
  })
  window.addEventListener('keydown', handleGlobalKeydown)
  window.addEventListener('beforeunload', handleBeforeUnload)
})
onBeforeUnmount(() => {
  if (themeTransitionFrame !== null) {
    window.cancelAnimationFrame(themeTransitionFrame)
    document.documentElement.classList.remove('theme-switching')
  }
  window.removeEventListener('keydown', handleGlobalKeydown)
  window.removeEventListener('beforeunload', handleBeforeUnload)
})
</script>

<template>
  <n-config-provider :theme="naiveTheme" :theme-overrides="themeOverrides">
    <n-message-provider>
      <n-dialog-provider>
        <n-global-style />
        <div class="app-shell" :class="{ 'platform-darwin': platform === 'darwin' }">
          <div class="app-titlebar">
            <span class="app-titlebar__brand">
              {{ appName }}
              <span v-if="appVersion" class="app-titlebar__version">v{{ appVersion }}</span>
              <span class="app-titlebar__tag">开源免费</span>
              <span class="app-titlebar__qq">QQ交流群 1077457764</span>
            </span>
            <div v-if="appStore.hasHydrated" class="app-titlebar__tools">
              <TitlebarModelSwitcher />
              <TitlebarAiTaskCenter />
              <button
                type="button"
                class="app-titlebar__theme-toggle"
                :title="bossKeyTitle"
                aria-label="老板键，快速隐藏窗口"
                @click="toggleBossKey"
              >
                <EyeOff :size="15" />
              </button>
              <button
                type="button"
                class="app-titlebar__theme-toggle"
                :class="{ 'is-dark': appStore.appSettings.darkMode }"
                :title="appStore.appSettings.darkMode ? '切换到浅色模式' : '切换到深色模式'"
                :aria-label="appStore.appSettings.darkMode ? '切换到浅色模式' : '切换到深色模式'"
                @click="toggleDarkMode"
              >
                <Sun v-if="appStore.appSettings.darkMode" :size="15" />
                <Moon v-else :size="15" />
              </button>
            </div>
          </div>
          <div class="app-content">
            <div v-if="appStore.hasHydrated && appStore.persistenceError" class="app-error-banner">
              <strong>本地数据读写异常</strong>
              <span>{{ appStore.persistenceError }}</span>
            </div>
            <main v-if="!appStore.hasHydrated" class="app-loading">
              <div class="app-loading__body">
                <h1>{{ appStore.persistenceError ? '工作区加载失败' : '正在载入本地工作区' }}</h1>
                <div class="app-loading__status">
                  <p id="workspace-load-step" role="status">{{ appStore.workspaceLoadProgress.message }}</p>
                  <span aria-hidden="true">{{ appStore.workspaceLoadProgress.percent }}%</span>
                </div>
                <progress
                  :class="{ 'is-error': appStore.persistenceError }"
                  :value="appStore.workspaceLoadProgress.percent"
                  max="100"
                  aria-label="工作区加载进度"
                  aria-describedby="workspace-load-step"
                />
                <template v-if="appStore.persistenceError">
                  <p class="app-loading__error" role="alert">{{ appStore.persistenceError }}</p>
                  <n-button type="primary" @click="appStore.initialize()">重试加载</n-button>
                </template>
              </div>
            </main>
            <Transition v-else name="view-fade" mode="out-in">
              <ProjectCenter v-if="appStore.currentView === 'projects'" key="projects" />
              <ProjectWizardPage v-else-if="appStore.currentView === 'wizard'" key="wizard" />
              <ContinuationImportPage v-else-if="appStore.currentView === 'continuation-import'" key="continuation-import" />
              <ChapterStudioPage v-else-if="appStore.currentView === 'chapter-studio'" key="chapter-studio" />
              <DeconstructionLibraryPage v-else-if="appStore.currentView === 'deconstruction-library'" key="deconstruction-library" />
              <SkillsPage v-else-if="appStore.currentView === 'skills'" key="skills" />
              <CoverWorkbenchPage v-else-if="appStore.currentView === 'cover-workbench'" key="cover-workbench" />
              <FanqieTrendsPage v-else-if="appStore.currentView === 'fanqie-trends'" key="fanqie-trends" />
              <WorkbenchPage v-else key="workbench" />
            </Transition>
          </div>
        </div>
      </n-dialog-provider>
    </n-message-provider>
  </n-config-provider>
</template>
