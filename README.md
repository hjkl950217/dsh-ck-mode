# dsh-ck-mode

DeepSeek Harness（DSH）的「CK 模式」：一个会话模式（agent preset），让模型干活时边做边说、持续汇报进度。工具调用沿用 PTC 的程序方式（写一小段程序，程序里连续调用工具）。

## 功能

- **边做边说**：每次调用 `run_code` 前先用 1-2 句中文说明刚确认了什么、这次要做什么；程序内部连续调用不必逐个说。
- **看得见的进度提醒**：连续沉默达到阈值后，在对话里注入一条真实的用户消息提醒汇报，会话日志也查得到。只统计已提交的响应，中断和失败重试不计；提醒附上次汇报的节选（最多 `excerptChars` 字），要求只讲新增进展。
- **汇报完继续做**：模型只写了汇报、没调工具就停住时，自动补一次继续（默认开启）。
- **清单陈旧提醒**：任务清单有未完成项、又连续多步没更新时，提醒模型整份重发。
- **硬拦截**：连续沉默达到阈值（默认 20 步）时直接拒绝模型本次发起的工具调用；把 `denyAfter` 设为 `0` 可关闭。
- **防重复（防死循环）**：连续用完全相同的参数调用同一个工具达到阈值时，注入一条提醒，要求模型先看结果、换做法或收尾。纯代码规则，不依赖模型判断；直接调用和程序内部的嵌套调用都会检查。阈值等参数内置在插件里，不需要配置。
- **系统提示词前置指令**：`extraInstructions` 以 `order: -2000` 注册，排在 `harness:identity`（-1000）和 persona 之前，是系统提示词里最先渲染的一段。
- **版本兼容与回退**：不设 DSH 版本上限；版本超出已验证范围时不加载 CK 功能，会话自动回退到 PTC 模式，并在每轮正式回复末尾机械性追加提示。

## 安装

在 DSH 的插件页面添加：

```
github:hjkl950217/dsh-ck-mode
```

或命令行：

```bash
dsh plugin --profile <profile> add github:hjkl950217/dsh-ck-mode
```

重启 DSH，新建会话，在模式选择器里选「CK 模式」。

要求：DSH `>=0.3.0-rc.2`（已适配 0.3.x / 0.4.x），Node.js `>=20`。

### 版本超出支持范围时的回退

插件不设 DSH 版本上限。当前实现按主次版本判定：`0.3.x` / `0.4.x` 视为已验证，正常加载 CK；其他版本（例如 `0.5.0` 及以上）走回退路径：

- **不加载 CK 功能**：`src/cordis.patch.yml` 的版本门控把 `preset-ck` 行禁用，CK 的 persona、进度提醒、防重复等都不挂载。
- **会话照常打开**：根级 `ck-config` 行（`src/config.js`）用当前 DSH 安装自带的官方 PTC 预设清单（`@deepseek-ai/dsh-web-app/presets/ptc.patch.yml`）动态注册一个 id 仍为 `ck` 的回退预设。历史 CK 会话（日志里 `agentPreset: "ck"`）和 `selectedDefault: ck` 都能继续解析，以 PTC 模式打开并工作。
- **每轮追加提示**：回退状态下，`llm/stream` 监听会在主会话的正式回复（无工具调用、以 `stop` 或 `max-tokens` 收尾）末尾机械性插入固定文本：

  ```
  目前ck-mode不支持该dsh版本，已回退到ptc模式。请更新插件
  ```

  这段文本随同一次流进入 `assistant/message`，不依赖模型是否遵守提示词；子代理会话与辅助调用（compaction、标题生成等）不会注入。

回退无需额外配置。回退预设注册失败只记日志，不影响 `ckConfig` 服务。

### 在 dsh-go 里使用

把下面的提示词复制到 dsh-go 的会话里发送，让它安装：

```
访问 `https://github.com/hjkl950217/dsh-ck-mode` 仓库，然后安装一下
```

## 配置

直接安装后下表的默认值即可生效，不需要额外配置。要调整时，在 profile 的 `cordis.patch.yml` 里覆盖根级 `ck-config` 行，只写要改的字段，其余用默认值：

```yaml
- id: ck-config
  name: dsh-ck-mode/config
  config:
    denyAfter: 0
    extraInstructions: '思考时使用简体中文'
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `remindAfter` | `3` | 连续沉默多少步后提醒 |
| `repeatInterval` | `8` | 提醒后再积累多少步重复提醒；`0` 表示一段沉默只提醒一次 |
| `denyAfter` | `20` | 连续沉默多少步后拒绝直接工具调用；`0` 表示关闭 |
| `includeSubagents` | `false` | 是否也提醒子代理会话 |
| `continueAfterReport` | `true` | 模型只写汇报就停住时，是否补一次继续 |
| `excerptChars` | `400` | 提醒里引用上次汇报的最大字数（最小 40） |
| `todoRemindAfter` | `5` | 清单有未完成项且连续多少步没更新时提醒；`0` 表示关闭 |
| `extraInstructions` | `'思考时**必须**使用简体中文!'` | 插入在系统提示词最前面的额外指令（最先渲染）；`''` 表示不追加 |
| `denialReason` | 内置文案 | 硬拦截时返回给模型的拒绝理由 |
| `fallbackNotice` | 内置文案 | 版本回退时每轮追加的提示文本，仅回退状态下生效 |

## 工作原理

- `src/cordis.patch.yml` 注册两行：`preset-ck`（CK 预设，含 persona 与 `ck-progress` 插件）和根级 `ck-config`。
- `src/index.js`（`ck-progress`）不静态导入任何宿主包，只用 Node 内置模块；按 Agent 用 `WeakMap` 保存状态，监听 `agent/pre-step`、`agent/assistant-stream`、`agent/turn-stopping`、`tools/post-execute`、`session/event` 等事件。
- 可调参数放根级 `ck-config`，由 `ctx.provide('ckConfig', ...)` 提供给预设内的 `ck-progress` 读取（预设内部的行无法被 profile patch 按 id 覆盖）。
- `src/fallback-preset.js` 负责超范围时读取官方 PTC 清单并注册回退预设；`src/fallback-notice.js` 负责回退提示语的流注入。

## 开发与自测

```bash
node test/ck-progress-selftest.mjs
```

离线自测用 mock 的宿主接口驱动插件，覆盖进度提醒、防重复、系统提示词排序、版本门控、回退预设与提示语注入等场景。

## License

MITNC-1.0（MIT + NO CLAUDE License），全文见 [LICENSE](LICENSE)。
