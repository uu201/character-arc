<div align="center">

<img src="resources/icon.png" alt="CharacterArc Logo" width="120" height="120" />

# CharacterArc

### 弧光 ·  AI 小说创作桌面应用

<p>
  面向需要长期维护项目设定、角色关系、剧情结构与章节正文的创作者
</p>

<p>
  📘 <a href="https://ecnnfa0ullkb.feishu.cn/wiki/CuMxwE8xwiZyIkkYDDfcdmpjnRe?from=from_copylink"><strong>CharacterArc（弧光）使用教程图文版</strong></a>
</p>

<p>
  <img alt="License" src="https://img.shields.io/badge/license-MIT-22c55e?style=flat-square" />
  <img alt="Version" src="https://img.shields.io/badge/version-v1.24.2-f59e0b?style=flat-square" />
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows-0ea5e9?style=flat-square" />
  <img alt="Electron" src="https://img.shields.io/badge/Electron-37-47848f?style=flat-square&logo=electron&logoColor=white" />
  <img alt="Vue" src="https://img.shields.io/badge/Vue-3.5-42b883?style=flat-square&logo=vue.js&logoColor=white" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5.9-3178c6?style=flat-square&logo=typescript&logoColor=white" />
  <img alt="Vite" src="https://img.shields.io/badge/Vite-7-646cff?style=flat-square&logo=vite&logoColor=white" />
</p>

<p>
  <a href="#-功能概览">功能概览</a> ·
  <a href="#-截图">截图</a> ·
  <a href="#-快速开始">快速开始</a> ·
  <a href="#-技术栈">技术栈</a> ·
  <a href="#-内置-skill-包">Skill 包</a> ·
  <a href="#-鸣谢">鸣谢</a>
</p>

</div>

---

## ✨ 项目简介

CharacterArc（弧光）不是"只会对话的 AI 壳子"，而是一套围绕小说项目组织、章节写作与 AI 协作搭起来的桌面工作台。

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>🏠 本地优先</h4>
      <p>项目数据保存在本机 SQLite，无需依赖在线服务，写作内容完全自己掌控。</p>
    </td>
    <td width="50%" valign="top">
      <h4>📦 项目隔离</h4>
      <p>每个项目独立维护设定、章节、知识库与 AI 运行记录，互不干扰。</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h4>📖 章节导向</h4>
      <p>大纲、灵感、知识和 AI 能力最终都围绕章节创作落地。</p>
    </td>
    <td width="50%" valign="top">
      <h4>🧩 Skill 驱动</h4>
      <p>AI 调用可按任务自动匹配内置 / 项目级 Skill 包，并支持 Agent Loop 调度。</p>
    </td>
  </tr>
  <tr>
    <td colspan="2" valign="top">
      <h4>🌐 多厂商接入</h4>
      <p>支持 Codex CLI、OpenAI 兼容接口（DeepSeek、通义千问、智谱、Kimi、SiliconFlow、Ollama 等）和 Anthropic 协议（官方及中转站）。</p>
    </td>
  </tr>
</table>

## 🚀 功能概览

<details open>
<summary><b>📂 项目与资料</b></summary>

- **项目中心**：创建、查看、编辑、删除小说项目
- **新建项目向导**：填写题材、篇幅、简介，可调用 AI 生成首批设定与大纲
- **创作记忆面板**：按分卷维护计划、进度、伏笔和素材，支持参考作品拆解
- **知识中心**：沉淀项目事实、创作记忆、参考资料与风格分析结果
- **技能系统**：支持启用内置 Skill，也支持为单项目导入额外 Skill 包

</details>

<details open>
<summary><b>🌍 世界观与结构</b></summary>

- **世界观 / 角色 / 组织 / 关系管理**：维护小说基础设定资产；世界观批量生成会将英文分类统一归一为中文分类
- **关系图谱**：可视化角色关系与组织关联（Cytoscape）
- **剧情大纲**：双栏交错时间线布局，按分卷组织剧情节点，支持拖拽排序与 AI 扩写
- **剧情线索**：辅助维护伏笔、悬念和回收计划

</details>

<details open>
<summary><b>✍️ 章节创作</b></summary>

- **三栏布局**：目录树 + 正文编辑器 + AI 侧边栏
- **按大纲新建章节**：新建章节时先选择大纲节点，自动带入标题、摘要、字数目标并建立绑定
- **富文本编辑**：基于 TipTap，支持搜索替换、格式化、选区动作
- **自动保存与历史版本**：编辑后自动落盘，支持手动快照与回滚
- **阅读模式 / 专注模式**：以更接近成稿阅读的方式检查节奏
- **字数目标**：按章节设置目标字数并跟踪完成度
- **导出**：章节正文可导出为 `.txt` / `.docx`，工作区可导出 JSON 快照

</details>

<details open>
<summary><b>🤖 AI 辅助</b></summary>

- 章节润色、续写、改写、节奏调整
- 章节摘要生成、伏笔识别、后续剧情链生成
- **章节初稿流程**：写作备忘 → 初稿 → 审计 → 自动修复 / 去 AI 味 / 写作日志，可按步骤配置
- AI 初稿流式生成、场景规划、章节分析
- **推理内容隔离**：兼容 MiniMax、DeepSeek、通义、Kimi、GLM 等模型的 reasoning 字段，并避免思考标记写入正文
- **接口错误详情**：优先展示中转站返回的 `error` / `message` / `responseBody` 和 HTTP 状态码
- 灵感发散包生成、参考作品深度拆解
- **全局助手 v2**：跨项目资料检索、设定修改、审计沉淀和暂存变更审阅
- **工作稿复查**：同一轮内可以连续改稿、重读并对比历史版本。此前轮次的待审阅提案可单独查看，确认写回后才会进入正文。
- **长篇检索与核对**：可按章节范围追踪人物或道具的每处出现，查看字数和对白占比，分析设定修改影响，核对角色状态、时间线和伏笔。语义搜索依赖已建立的章节向量索引及可用的 Embedding 服务。
- **世界状态维护**：全局助手可暂存六类世界状态的新增、修改和删除。按章回查时使用从 1 开始的章号。角色按快照回查，关系仅保留最近记录，倒计时不支持历史还原。
- **Agent Loop 模式**：让模型按 Skill 索引与工具注册表循环思考，v2 可按对话自动匹配 Skills
- **请求用量** 在 AI 日志的请求明细中查看每次调用的系统提示词、工具定义和工具结果字符数。助手按任务筛选工具，重复的长结果会引用先前的调用。字符数用于定位上下文开销，实际 Token 用量以模型服务返回的数据为准。
- **任务进度面板**：统一查看正在运行与历史 AI 任务

</details>

<details open>
<summary><b>🎨 封面工作台</b></summary>

- 面向平台（番茄、起点、晋江、知乎盐言、七猫、刺猬猫等）生成封面 Prompt
- 调用图像模型生成预览图，可在工作台中对比历史版本

</details>

## 📸 截图

下面这组截图按实际创作流程排列，基本覆盖了弧光从项目管理、拆书沉淀、Skill 配置到章节写作和封面生成的主要体验。

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/assets/homepage.png"><img src="docs/assets/homepage.png" alt="项目中心" /></a>
      <br /><sub><b>项目中心</b> · 集中管理所有小说项目</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/assets/overview.png"><img src="docs/assets/overview.png" alt="项目概览" /></a>
      <br /><sub><b>项目概览</b> · 基础信息、设定资产、章节进度一目了然</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/assets/book_disassembly.png"><img src="docs/assets/book_disassembly.png" alt="拆书与知识库" /></a>
      <br /><sub><b>拆书与知识库</b> · 导入参考作品后沉淀风格分析、知识条目与仿写参考</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/assets/skills_show.png"><img src="docs/assets/skills_show.png" alt="Skill 系统" /></a>
      <br /><sub><b>Skill 系统</b> · 为项目启用内置或扩展 Skill，增强不同写作任务的 AI 输出</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/assets/story_line.png"><img src="docs/assets/story_line.png" alt="剧情大纲" /></a>
      <br /><sub><b>剧情大纲</b> · 双栏交错时间线，支持拖拽排序与 AI 扩写</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/assets/chapter_creation.png"><img src="docs/assets/chapter_creation.png" alt="章节创作" /></a>
      <br /><sub><b>章节创作</b> · 目录树 + TipTap 编辑器 + AI 侧边栏</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <a href="docs/assets/cover_design.png"><img src="docs/assets/cover_design.png" alt="封面工作台" width="60%" /></a>
      <br /><sub><b>封面工作台</b> · 多平台封面 Prompt 生成与历史版本对比</sub>
    </td>
  </tr>
</table>

## 🧱 技术栈

| 层 | 技术 |
|---|---|
| 框架 | Electron + Vue 3 + TypeScript |
| 状态管理 | Pinia |
| UI 组件库 | Naive UI |
| 构建工具 | electron-vite (Vite 7) |
| 富文本编辑 | TipTap |
| 持久化 | SQLite（主进程） |
| 关系图谱 | Cytoscape |
| AI 接入 | Vercel AI SDK（OpenAI / Anthropic）+ 本机 Codex CLI |
| 文档解析 | mammoth (.docx)、marked (Markdown) |

## 📋 环境要求

- **Node.js** 18+
- **pnpm** 10+
- **Windows / macOS**（打包需使用目标平台运行：Windows 打 NSIS，macOS 打 DMG/ZIP）

## ⚡ 快速开始

```bash
# 安装依赖
pnpm install

# 启动开发环境（同时启动 Electron 主进程 + Vite 渲染进程）
pnpm run dev

# 类型检查 + 构建
pnpm run build

# 打包 Windows 安装程序
pnpm run dist:win

# 打包 macOS 安装包（在 macOS 上运行）
pnpm run dist:mac
```

macOS 产物为 ad-hoc 签名、未公证的 `.dmg` / `.zip`，适合内部安装测试；正式分发给普通用户需要配置 Apple Developer 证书与 notarization。

## 🍎 macOS 自动打包

仓库内置 GitHub Actions 工作流 `.github/workflows/release.yml`：

- `workflow_dispatch`：手动触发构建
- `v*` tag push：版本标签触发构建
- 相关打包配置变更的 PR：验证 macOS 打包

工作流分别在 `macos-26` 与 `macos-26-intel` runner 上构建 Apple Silicon (`arm64`) 和 Intel (`x64`) 产物，并上传到 Actions artifacts。macOS runner 版本以 GitHub-hosted runners 当前提供的镜像标签为准；当前配置使用 ad-hoc 签名且未做公证。如需正式发布，需补充 `CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` 等 secrets 并启用 Developer ID 签名/公证流程。

### 🔑 配置 AI

首次进入应用后，在「设置」面板中填写：

<table>
  <tr>
    <td width="50%" valign="top">
      <b>📝 文本生成</b>
      <ul>
        <li>支持维护多套接口配置，并在标题栏快速切换</li>
        <li>Codex CLI：复用本机登录状态，无需 API Key；支持自动查找路径、拉取模型和设置推理强度</li>
        <li>协议类型：OpenAI 兼容协议 / Anthropic 协议</li>
        <li>Base URL（只需填域名或路径前缀，系统自动补全 /v1）</li>
        <li>API Key</li>
        <li>模型名称（支持从接口自动拉取）</li>
        <li>OpenAI 兼容中转默认使用 Chat Completions；官方 OpenAI 使用 Responses API</li>
        <li>思考内容是否可见取决于模型和中转站是否透传 reasoning 字段；正文落盘前会清理常见思考标记</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <b>🖼️ 图像生成</b>（封面工作台使用）
      <ul>
        <li>图像模型、API Key、Base URL</li>
      </ul>
    </td>
  </tr>
</table>

## 📁 项目结构

<details>
<summary>点击展开完整目录树</summary>

```
CharacterArc/
├── electron/
│   ├── main/
│   │   ├── ai/                    # AI 管线
│   │   │   ├── agent/             # Agent Loop、系统提示词、工具注册表
│   │   │   ├── prompts/           # 通用提示词片段
│   │   │   ├── runtime/           # 任务调度、上下文构建
│   │   │   ├── runtime-v2/        # Assistant Runtime v2、暂存变更与上下文路由
│   │   │   ├── skills/            # Skill 加载与匹配
│   │   │   ├── tasks/             # 各 AI 任务 handler
│   │   │   └── transport/         # 模型传输层（OpenAI 兼容 / Anthropic / 图像）
│   │   ├── index.ts               # 主进程入口
│   │   ├── register-main-ipc.ts   # IPC 注册
│   │   ├── window-manager.ts      # 窗口管理
│   │   ├── workspace-store.ts     # SQLite 建表、迁移、快照读写
│   │   └── knowledge-retrieval.ts # 章节调用前的本地知识检索
│   ├── preload/                   # window.characterArc 桥接层
│   └── shared/                    # 主进程/渲染层共享类型
├── renderer/
│   └── src/
│       ├── components/            # 业务组件
│       │   ├── chapterWorkspace/  # 章节创作工作区
│       │   └── home/              # 首页/项目中心
│       ├── features/              # 功能模块（ai、chapters、cover、knowledge、relations...）
│       ├── pages/                 # 页面级视图
│       ├── stores/                # Pinia Store
│       ├── styles/                # 全局样式
│       ├── theme/                 # 主题与设计令牌
│       ├── types/                 # 共享类型
│       └── utils/                 # 工具函数
├── resources/
│   ├── icon.ico / icon.png        # 应用图标
│   └── skills/                    # 内置 Skill 包
├── electron.vite.config.ts
├── package.json
└── tsconfig.json
```

</details>

## 🏛️ 架构概览

```
┌─────────────────────────────────────────────────────────┐
│                    Electron 主进程                        │
│  ┌──────────┐  ┌──────────┐  ┌──────────────────────┐  │
│  │ 窗口管理  │  │  SQLite  │  │     AI 管线          │  │
│  │          │  │ 读写/迁移 │  │ 调度 → Skill → 模型  │  │
│  └──────────┘  └──────────┘  └──────────────────────┘  │
├─────────────────── IPC 桥接 ────────────────────────────┤
│                    Vue 渲染层                            │
│  ┌──────────┐  ┌──────────┐  ┌──────────────────────┐  │
│  │  Pinia   │  │  TipTap  │  │    Naive UI 组件     │  │
│  │  Store   │  │  编辑器  │  │                      │  │
│  └──────────┘  └──────────┘  └──────────────────────┘  │
└─────────────────────────────────────────────────────────┘
```

> **数据流**：启动 → 主进程建窗 → 渲染层初始化 Store → 从 SQLite 加载工作区 → 用户编辑 → Pinia 更新 → 防抖写回 SQLite → AI 请求统一由主进程调用

## 🧰 内置 Skill 包

应用当前在 `resources/skills/` 下内置 3 组、共 30 个 Skill。技能面板会按来源分组展示，开发版与打包版使用同一套目录结构；外部工具类技能按兼容性标记保留，不一定默认启用。

| 来源 | 数量 | 代表 Skill | 说明 |
|---|---:|---|---|
| `oh-story-claudecode` | 14 | `story-long-write`、`story-short-write`、`story-review` | 核心网文写作工作流，覆盖长短篇规划、写作、拆文、扫榜、审稿、去 AI 味、封面与发布资料准备 |
| `community-skills` | 3 | `humanizer-zh`、`style-fingerprint`、`style-fusion` | 通用风格与润色能力，适合中文去 AI 味、风格提取和风格融合 |
| `Distilled-Novel-Toolbox` | 13 | `novel-pacing`、`novel-worldbuilding`、`novel-commercialization` | 工程化网文知识库，覆盖题材、人设、世界观、节奏、情绪、爽点、润色、平台、合规与反检测 |

### `oh-story-claudecode`

- `story-long-write`、`story-long-analyze`、`story-long-scan`
- `story-short-write`、`story-short-analyze`、`story-short-scan`
- `story`、`story-setup`、`story-import`、`story-review`
- `story-cover`、`story-deslop`、`story-publish`、`browser-cdp`

### `community-skills`

- `humanizer-zh`：中文小说去 AI 味润色
- `style-fingerprint`：提取参考文本的风格指纹
- `style-fusion`：组合多个来源的风格特征

### `Distilled-Novel-Toolbox`

- `novel-anti-detection`：反 AI 检测与混合创作风控
- `novel-character-design`：主角、配角、反派与人物弧光设计
- `novel-commercialization`：平台选择、签约与商业化方向
- `novel-compliance`：平台规则、敏感词与内容合规
- `novel-emotion`：情绪曲线、共情点与沉浸感设计
- `novel-genres`：题材选择、子类融合与赛道判断
- `novel-innovation`：反套路、微创新与趋势参考
- `novel-language-style`：文风、视角、修辞与画面感
- `novel-pacing`：开篇、断章、高潮与整体节奏
- `novel-pleasure-points`：爽点设计与疲劳管理
- `novel-polishing`：润色、去 AI 味与风格增强
- `novel-tools`：提示词、写作工作流与发布分析
- `novel-worldbuilding`：世界观、势力、规则与设定一致性

> `resources/skills/<来源>/<skill-id>/SKILL.md` 会被自动扫描为内置 Skill；同级的 `scripts/` 等辅助目录不会被当成 Skill。
>
> 还可以导入独立的 Skill 包，作用范围仅限该项目。

2026-11-27 已核对并同步第三方仓库默认分支：Oh Story `0.12.1`、Distilled Novel Toolbox `2.0.0`、Humanizer-zh `2026-09-23` 修订。精确提交、来源目录和本地适配记录见 [`resources/skills/upstream-lock.json`](resources/skills/upstream-lock.json)。同步时保留 CharacterArc 的 manifest 任务映射和启用策略；`style-fingerprint`、`style-fusion` 为本地维护技能，保留原样。Humanizer-zh 的小说替换词库仅作措辞参考，以新版技能的语义保留约束为准。

在全局助手或章节助手中，可以要求“按这个 Skill 的流程引导我”。助手通过 `skill_workflow` 记录步骤，遇到尚未决定的选题、方案或关键方向时，通过 `skill_ask_user` 展示选择卡片并暂停。可选择已有选项或填写自定义回答，确认后从暂停步骤继续；问题、答案和此前已确认的决定会随会话保存。项目成果仍通过现有暂存区审阅写回，原技能的外部 CLI、文件目录和子代理流程需按当前宿主能力执行。

自动模式优先依据本轮明确需求推荐技能，写作阶段和章节背景仅作辅助，不为凑满数量加载无关技能；模型也可从已启用且兼容的技能中按需补选，实际加载项会记录到本轮技能回执，并支持后续选择与续接。“仅使用指定”严格限制为所选技能，“不使用”关闭技能工具。用户明确说“不要使用某技能”时，本轮不推荐或加载该技能；停用和仅外部可用的技能始终不会被补选执行。

## 💾 数据存储

应用数据保存在 Electron 用户目录下：

- 📊 **数据库**：`<userData>/data/workspace.db`（SQLite）
- 📦 **项目 Skill**：`<userData>/project-skills/<project-scope>`

> 🔒 所有数据完全本地，不上传任何第三方服务。

## 🙏 鸣谢

- [oh-story-claudecode](https://github.com/zenstory-ai/oh-story-claudecode) — 提供了核心写作 Skills 的方法论与 prompt 工程基础
- [dama-cyber/Distilled-Novel-Toolbox](https://github.com/dama-cyber/Distilled-Novel-Toolbox) — 提供了小说工作流与创作辅助方向的参考

## 🔗 友情链接

- [LINUX DO](https://linux.do) — 新的理想型社区

## 💬 交流群

<a href="https://qm.qq.com/q/lTQfy3AYvY"><img src="docs/assets/qq.jpg" alt="QQ群二维码" width="200" /></a>

点击链接加入群聊：https://qm.qq.com/q/lTQfy3AYvY

## 📄 License

[MIT](./LICENSE) © zhouyeshan

<div align="center">

<sub>如果这个项目对你有帮助，欢迎 Star ⭐ 支持一下</sub>

</div>
