# dsh-ck-mode

DeepSeek Harness（DSH）的「CK 模式」：一个会话模式（agent preset），让模型干活时边做边说、持续汇报进度。工具调用沿用 PTC 的程序方式（写一小段程序，程序里连续调用工具）。

## 功能

- **边做边说**：每次调用 `run_code` 前先用 1-2 句中文说明刚确认了什么、这次要做什么；程序内部连续调用不必逐个说。
- **看得见的进度提醒**：连续沉默达到阈值后，在对话里注入一条真实的用户消息提醒汇报，会话日志也查得到。只统计已提交的响应，中断和失败重试不计；提醒附上次汇报的节选（最多 `excerptChars` 字），要求只讲新增进展。
- **反水话检测**：短过渡语（「好的」「让我看看」「let me check」等，≤28 字符）不算向用户汇报，不重置沉默计数、不记成上次汇报节选，也不能用来绕过硬拦截（`ignoreFillerText`，默认开启）。
- **汇报完继续做**：模型只写了汇报、没调工具就停住时，自动补一次继续（默认开启）。
- **清单陈旧提醒**：任务清单有未完成项、又连续多步没更新时，提醒模型整份重发。
- **硬拦截**：连续沉默达到阈值（默认 20 步）时直接拒绝模型本次发起的工具调用；把 `denyAfter` 设为 `0` 可关闭。
- **防重复（防死循环）**：连续用完全相同的参数调用同一个工具达到阈值时，注入一条提醒，要求模型先看结果、换做法或收尾。纯代码规则，不依赖模型判断；直接调用和程序内部的嵌套调用都会检查。阈值等参数内置在插件里，不需要配置。
- **轮次收尾守卫**（`verifyGate`，默认关闭）：本轮改了文件却没有任何成功的验证命令，或末尾连续失败达到 `failStreak`（默认 2）次，就在 `agent/turn-stopping` 用 `steer` 打回本轮，每轮最多 `maxSteersPerTurn`（默认 2）次，第二次措辞更硬。纯文档改动（`.md/.mdx/.txt/.rst/.adoc`）豁免；PTC 下程序内部的 `tool/ptc-dispatch` 写入与 shell 调用同样识别。
- **系统提示词前置指令**：`extraInstructions` 以 `order: -2000` 注册，排在 `harness:identity`（-1000）和 persona 之前，是系统提示词里最先渲染的一段。
- **预设现场派生**：CK 预设不再静态拷贝官方 PTC 清单，而是在运行时从当前 DSH 自带的官方 PTC 清单派生（见「工作原理」），官方升级自动继承。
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

- **不加载 CK 功能**：`src/config.js` 的版本门控不走 CK 派生分支，CK 的 persona、进度提醒、防重复等都不挂载。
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
    verifyGate: true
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
| `ignoreFillerText` | `true` | 短过渡语（≤28 字符的「好的」「让我看看」等）不重置沉默计数、不记成上次汇报 |
| `verifyGate` | `false` | 轮次收尾守卫总开关；开启后改完没验证或同一修法连错两次会被 `steer` 打回 |
| `failStreak` | `2` | 本轮末尾连续失败多少次触发 unstick 打回 |
| `maxSteersPerTurn` | `2` | 每轮收尾守卫最多打回几次 |
| `evidence` / `unstick` | `true` | `verifyGate` 开启后，两条规则各自的开关 |
| `mutationTools` | `['write','edit']` | 算「改文件」的工具名；PTC 下按 `tool/ptc-dispatch` 的嵌套工具名匹配 |
| `checkTools` | `['bash','pwsh']` | 算「验证」的工具名 |
| `documentationSuffixes` | `['.md','.mdx','.txt','.rst','.adoc']` | 这些后缀的改动豁免验证门 |
| `extraInstructions` | `'思考时**必须**使用简体中文!'` | 插入在系统提示词最前面的额外指令（最先渲染）；`''` 表示不追加 |
| `denialReason` | 内置文案 | 硬拦截时返回给模型的拒绝理由 |
| `fallbackNotice` | 内置文案 | 版本回退时每轮追加的提示文本，仅回退状态下生效 |

## 工作原理

- `src/cordis.patch.yml` 只注册根级 `ck-config` 一行。CK 预设由 `src/config.js` 在运行时调用 `src/preset-derive.js` 现场派生：先 `ctx.agentPresets.readDocument('ptc')` 取官方 PTC 清单文本，失败再读安装目录的 `ptc.patch.yml`，都失败只告警。派生差异：persona 前缀换成 CK 文案（`src/persona.js`）、移除 `progress-updates`、`tool-todo` 的 `reminder.enabled` 置 `false`、在 `tool-registry-ptc` 之后插入 `ck-progress` 行；其余官方行与 `!!js` 表达式原样保留。
- `src/index.js`（`ck-progress`）不静态导入任何宿主包，只用 Node 内置模块；按 Agent 用 `WeakMap` 保存状态，监听 `agent/pre-step`、`agent/assistant-stream`、`agent/turn-stopping`、`tools/post-execute`、`session/event` 等事件。
- `src/filler.js` 是反水话的纯函数模块（`isHollowFiller` / `isSubstantiveReport`），`src/turn-guard.js` 是轮次收尾守卫，两者都不静态导入宿主包。
- 可调参数放根级 `ck-config`，由 `ctx.provide('ckConfig', ...)` 提供给预设内的 `ck-progress` 读取（预设内部的行无法被 profile patch 按 id 覆盖）。
- `src/fallback-preset.js` 负责超范围时读取官方 PTC 清单并注册回退预设；`src/fallback-notice.js` 负责回退提示语的流注入。

## 开发与自测

```bash
node test/ck-progress-selftest.mjs
node test/filler-selftest.mjs
node test/turn-guard-selftest.mjs
node test/preset-derive-selftest.mjs
```

离线自测用 mock 的宿主接口驱动插件，覆盖进度提醒、防重复、反水话、收尾守卫、预设现场派生、系统提示词排序、版本门控、回退预设与提示语注入等场景。

## 版本记录

- **v1.6.0**：吸收市场「工作流与自动化」三个插件：轮次收尾守卫（`verifyGate`）、反水话检测（`ignoreFillerText`）、CK 预设改为运行时从官方 PTC 现场派生；离线自测 310 项。
- **v1.5.0**：版本门控与 PTC 回退、回退提示语、系统提示词前置指令。
- **v1.4.0**：防重复（防死循环）检测。

## License

MITNC-1.0（MIT + NO CLAUDE License），全文见 [LICENSE](LICENSE)。
