<div align="center">

<img src="resources/icon.png" alt="CharacterArc Logo" width="120" height="120" />

# CharacterArc

### 弧光 · AI 小说创作桌面应用

<p>
  在同一个工作台管理设定、角色、大纲和正文，用 AI 查资料、分析剧情和协作改稿
</p>

<p>
  📘 <a href="https://ecnnfa0ullkb.feishu.cn/wiki/CuMxwE8xwiZyIkkYDDfcdmpjnRe?from=from_copylink"><strong>CharacterArc（弧光）使用教程图文版</strong></a>
</p>

<p>
  <img alt="License" src="https://img.shields.io/badge/license-MIT-22c55e?style=flat-square" />
  <img alt="Version" src="https://img.shields.io/badge/version-v1.24.3-f59e0b?style=flat-square" />
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0ea5e9?style=flat-square" />
  <img alt="Electron" src="https://img.shields.io/badge/Electron-37-47848f?style=flat-square&logo=electron&logoColor=white" />
  <img alt="Vue" src="https://img.shields.io/badge/Vue-3.5-42b883?style=flat-square&logo=vue.js&logoColor=white" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5.9-3178c6?style=flat-square&logo=typescript&logoColor=white" />
  <img alt="Vite" src="https://img.shields.io/badge/Vite-7-646cff?style=flat-square&logo=vite&logoColor=white" />
</p>

<p>
  <a href="#-快速开始">快速开始</a> ·
  <a href="#-功能概览">功能概览</a> ·
  <a href="#-截图">截图</a> ·
  <a href="#-开发与打包">开发与打包</a> ·
  <a href="#-内置-skill-包">Skill 包</a>
</p>

</div>

---

## ⚡ 快速开始

### 下载安装

打开 [GitHub Releases](https://github.com/uu201/character-arc/releases)，在发布页的「Assets」中按系统和处理器选择安装包。各版本的具体文件名见 [更新日志](CHANGELOG.md)。

| 系统 | 选择与安装 |
|---|---|
| Windows | Intel 或 AMD 电脑选 `-x64-setup.exe`，ARM 电脑选 `-arm64-setup.exe`。双击运行安装程序。 |
| macOS | Apple 芯片选 `arm64`，Intel 芯片选 `x64`。打开 `.dmg` 后把弧光拖到「应用程序」文件夹，也可使用同架构的 `.zip`。 |
| Linux | 按架构选择 `.AppImage`，授予执行权限后打开。Debian 和 Ubuntu 也可使用同架构的 `.deb`。 |

### 开始写作

1. 在项目中心新建小说项目。已有 TXT 正文时，也可以用「导入续写」创建项目。
2. 如需 AI 功能，打开「设置 → AI 接口配置」，选择服务商，填写其要求的 API Key、Base URL 和模型，并测试连接。可以保存多套配置，在标题栏切换。选择本机 Codex CLI 时，复用本机 CLI 的登录状态。
3. 在「AI 助手」里直接说出需求，例如「点评这两章」或「润色当前章」。明确要求修改时，助手会准备待审阅的暂存项。确认并写回后，改动才进入项目。

支持 OpenAI、Anthropic、DeepSeek、通义千问、Gemini 等服务商预设，也可使用自定义兼容接口或本地 Ollama。封面工作台的图像模型单独配置。

## 🚀 功能概览

<details open>
<summary><b>📂 项目与资料</b></summary>

- **新建项目与导入续写。** 从题材、篇幅和简介开始，也可以导入已有 TXT 正文，按需分析人物、关系和剧情，继续写下一章。
- **创作记忆。** 按分卷维护计划、进度和创作素材。
- **项目知识库与拆书知识库。** 整理项目事实、参考作品、拆书笔记和风格分析结果。

</details>

<details open>
<summary><b>🌍 世界观与结构</b></summary>

- 在角色图鉴、关系组织和世界观设定中维护项目资料，使用关系图谱查看角色与组织的关联。
- 按分卷组织剧情大纲，支持拖拽排序和 AI 扩写。用「剧情线索」记录伏笔、悬念和回收计划。

</details>

<details open>
<summary><b>✍️ 章节创作</b></summary>

- **章节工作室。** 在目录、编辑器与章节助手之间切换。左侧目录可以收起，编辑区顶部可返回工作台。
- **大纲与正文。** 可从大纲节点新建章节并带入标题、摘要、字数目标。正文支持富文本、搜索替换和选区操作。
- **保存与导出。** 正文自动保存，可查看和恢复章节历史版本，也可导出为 `.txt` 或 `.docx`。

</details>

<details open>
<summary><b>🤖 AI 辅助</b></summary>

- **全局助手。** 围绕当前项目检索资料、点评章节、核对时间线和伏笔，或按要求暂存设定变更。助手按需查资料并复用同一轮的读取结果。补读失败或停止时可以继续查看已生成的回答。
- **章节助手。** 结合当前章或选中的正文进行续写、润色和改写。暂存后可以继续读取本轮工作稿，核对修改是否符合要求。
- **长篇核对与初稿。** 可按章节范围追踪人物或道具、检查设定冲突，也可按配置生成写作备忘、章节初稿和审计结果。语义搜索需要章节向量索引和可用的 Embedding 服务。
- **技能选择。** 输入框旁可切换「自动匹配」「仅使用指定」或「不使用技能」。需要确认创作方向时，可在对话中选择或填写答案，再继续执行。
- **AI 调用日志。** 点击标题栏的日志图标查看耗时、Token 用量、响应预览和模型请求明细。单条日志右上角的「导出」可以把该轮已记录的对话、上下文与工具结果保存为 JSON，便于排查问题。

</details>

<details open>
<summary><b>🎨 封面工作台</b></summary>

- 面向平台（番茄、起点、晋江、知乎盐言、七猫、刺猬猫等）生成封面 Prompt
- 调用图像模型生成预览图，可在工作台中对比历史版本

</details>

## 📸 截图

这些截图展示项目中心、拆书、技能配置、章节写作和封面工作台的常用界面。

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

## 🛠️ 开发与打包

建议使用与仓库持续集成一致的 **Node.js 22** 和 **pnpm 10**。pnpm 的具体版本见 `package.json` 的 `packageManager`。

```bash
# 安装依赖
pnpm install --frozen-lockfile

# 启动开发环境（同时启动 Electron 主进程 + Vite 渲染进程）
pnpm run dev

# 类型检查并构建
pnpm run build
```

本机打包可在 Windows 上运行 `pnpm run dist:win`，在 macOS 上运行 `pnpm run dist:mac`，在 Linux 上运行 `pnpm run dist`。

[发布工作流](.github/workflows/release.yml) 会为 Windows、macOS 和 Linux 构建 x64 与 arm64 安装包，通过版本标签或手动触发时汇总到 GitHub 草稿发布。当前 macOS 安装包使用 ad-hoc 签名，未做 Apple 公证。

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
│   │   │   ├── protocol-adapter.ts # 模型接口协议适配
│   │   │   └── knowledge-retrieval.ts # 项目知识检索
│   │   ├── index.ts               # 主进程入口
│   │   ├── register-main-ipc.ts   # IPC 注册
│   │   ├── window-manager.ts      # 窗口管理
│   │   └── workspace-store.ts     # SQLite 建表、迁移、快照读写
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

渲染层通过 IPC 读取工作区和保存修改。主进程负责 SQLite、AI 请求、资料检索与暂存变更。

## 🧰 内置 Skill 包

应用在 [resources/skills/](resources/skills/) 下内置三组技能。技能面板按来源分组，能否在应用内执行取决于当前支持的工具。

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

在全局助手或章节助手中，可以要求按某个技能的流程执行。遇到待定的选题或关键方向时，可在对话卡片中选择或填写答案，确认后继续。已确认的选择随会话保存，项目改动通过暂存区审阅写回。

「自动匹配」根据本轮需求从已启用且兼容的技能中选择，实际使用的技能会记录在对话里。「仅使用指定」只使用已选技能。「不使用技能」仍可正常对话和使用项目工具。

## 💾 本地数据与备份

应用数据保存在 Electron 用户目录下：

- **工作区数据库**保存在 `<userData>/data/workspace.db`（SQLite）。可在设置中手动备份或回滚数据库。
- **项目技能**保存在 `<userData>/project-skills/<project-scope>`。
- **项目迁移**可通过项目设置导出或导入 `.carc` 归档。

项目保存在本机。使用在线 AI 接口时，完成当前请求所需的提示词和项目资料会发送给你选用的模型服务。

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
