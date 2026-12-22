# dsh-ck-mode

DeepSeek Harness（DSH）的「CK 模式」：一个会话模式（agent preset），让模型干活时持续向用户汇报进度，工具调用沿用 PTC 的程序方式（模型写一小段程序，在程序里连续调用多个工具）。

## 它做什么

模型连续调用工具时容易闷头干活，用户看不到进展。CK 模式在提示词和代码两层补上汇报机制：

- **边做边说**：每次调用 `run_code` 前先用 1-2 句中文说明刚确认了什么、这次要做什么；程序内部连续调用不必逐个说。
- **看得见的提醒**：连续沉默达到阈值后，在 `agent/pre-step` 注入一条真实的用户消息（进度提醒），对话里看得到，会话日志也查得到。
- **只认已提交的响应**：沉默判定只看落库成 `assistant/message` 的响应；中断和失败重试不计。
- **只讲新增进展**：提醒里带上一次汇报的节选（最多 400 字），要求不重复已经说过的内容。
- **汇报完继续做**：模型只写汇报、没调工具时，在轮末补一次继续，只补一次。
- **工作约定**：按耗时分档、意图不清先问、完成前可核对验收、任务清单随进度更新。
- **清单陈旧提醒**：清单有未完成项、连续多步没更新时，提醒模型整份重发清单（PTC 根下官方 `tool-todo` 提醒查不到 `todo_write` 工具，所以由 CK 自己实现）。
- **可选硬拦截**：连续沉默超过阈值时直接拒绝模型本次直接发起的工具调用（默认关闭）。

## 安装

在 DSH 的插件页面添加：

```
github:hjkl950217/dsh-ck-mode
```

或命令行：

```bash
dsh plugin --profile <profile> add github:hjkl950217/dsh-ck-mode
```

安装后重启 DSH，新建会话，在模式选择器里选「CK 模式」。

要求：DSH `>=0.3.0-rc.2 <0.4.0-0`，Node.js `>=20`。

## 在 dsh-go 里使用

包内声明了 dsh-go 原生清单 `dshGo`（协议 v1），贡献一个 `turn.note` 回合尾注。在 dsh-go 里打开会话后，每轮脚注末尾会显示 CK 模式在这一轮发出的进度提醒次数，例如「CK 已提醒 2 次」。

- 需要 dsh-go 主机装有兼容的 `dsh-go-bridge`；没有桥接的主机上这段不执行，CK 模式的预设与提醒照常工作。
- 尾注只显示提醒次数，不改变 CK 模式的提醒逻辑与配置。
- 在 dsh-go 的插件市场安装后，在模式选择器里选「CK 模式」即可。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖根级 `ck-config` 行：

```yaml
- id: ck-config
  name: dsh-ck-mode/config
  config:
    remindAfter: 3            # 连续几步沉默后才提醒（累积节奏）
    repeatInterval: 0         # 提醒后再积累几步重复；0 = 一段沉默只提醒一次
    denyAfter: 0              # 连续几步沉默后拒绝工具调用；0 = 关闭硬拦截
    includeSubagents: false   # 子代理会话是否也提醒
    continueAfterReport: true # 只写汇报就停住时是否补一次继续
    excerptChars: 400         # 提醒里引用上次汇报的最大字数
    todoRemindAfter: 5        # 清单有未完成项且连续几步没更新就提醒；0 = 关闭
    extraInstructions: ''     # 追加在 CK 模式系统提示词之后的额外指令（不改源码）
    denialReason: '先向用户汇报进度，再调用工具……'  # 硬拦截时返回给模型的拒绝理由
```

只写要改的字段即可，其余字段回退到默认值。

`ck-config` 是包在 profile 根级插入的一行，`ck-progress` 通过 `ctx.get('ckConfig')` 读取它。**不要写 `- id: ck-progress`**：它在预设 `preset-ck` 的 `config.plugins` 里，不在 profile 的 Loader 树中，profile patch 按 id 找不到它（实测 `applyEntryPatches` 报 entry not found）。要改预设内部的行，只能改插件源码的 `src/cordis.patch.yml`，或整行覆盖 `preset-ck`。

DSH 界面方面：设置页右上角有「打开配置文件」按钮（仅本机桌面端），会用系统默认文本编辑器打开当前 profile 的 `cordis.patch.yml`；DSH 没有内置的 YAML 编辑器，也没有 CK 配置项的设置表单（`dsh-settings` 的 schema 表单只对带 `.volatile()` Config schema 的 profile 根条目生成，CK 没有导出 schema）。

| 字段 | 默认 | 说明 |
|---|---|---|
| `remindAfter` | `3` | 连续沉默多少步后提醒 |
| `repeatInterval` | `0` | 提醒后再积累多少步重复；`0` 表示一段沉默只提醒一次 |
| `denyAfter` | `0` | 连续沉默多少步后拒绝直接工具调用；`0` 表示关闭 |
| `includeSubagents` | `false` | 是否也提醒子代理会话 |
| `continueAfterReport` | `true` | 只写汇报就停住时是否补一次继续 |
| `excerptChars` | `400` | 提醒里引用上次汇报的最大字数 |
| `denialReason` | 内置文案 | 硬拦截时返回给模型的拒绝理由；内置默认是「先向用户汇报进度，再调用工具：用 1-2 句中文说明刚完成什么、现在在做什么、下一步打算做什么。」 |
| `todoRemindAfter` | `5` | 清单有未完成项且连续多少步没更新就提醒；`0` 表示关闭 |
| `extraInstructions` | `''` | 追加在 CK 模式系统提示词之后的额外指令，不改源码即可加约束（如「思考时使用简体中文」） |

## 实现要点

- 只新增预设 `ck`（名称「CK 模式」），不改官方预设。
- 插件 `ck-progress` 与根级 `ck-config` 只使用 Node 内置模块，没有运行时依赖。
- 可调参数放在根级 `ck-config` 行（`src/config.js` 提供 `ckConfig` 服务），预设内的 `ck-progress` 用 `ctx.get('ckConfig')` 读取；预设内部行无法被 profile patch 按 id 覆盖。
- 状态按 Agent 保存在 WeakMap 里，同一个模式的会话共享同一个插件实例。
- 子代理会话默认不提醒：子代理的产出由父代理转述。
- **pre-step 基于 `decision.messages` 追加**，不用入参 `messages` 重组：更内层（或 `prepend`）的 listener 往 `decision.messages` 追加的消息（如运行时环境快照）不会被丢掉。
- 插件只用 Node 内置模块，不静态导入宿主包。
- 提醒进入会话历史后，后续每个请求都会带上它（约 200-300 token）；默认 `remindAfter: 3` 且 `repeatInterval: 0` 控制成本。

## 开发与测试

离线自测不需要 DSH：

```bash
node test/ck-progress-selftest.mjs
```

覆盖 52 项检查：可见提醒注入、沉默计数、中断与失败重试不计、累积节奏、重复间隔、上次汇报节选、续跑一次、子代理过滤、volatile 配置、硬拦截与豁免、同一步不重复注入与重入重放、清单陈旧提醒、`extraInstructions` 配置、根级 `ck-config` 服务覆盖，以及 dsh-go 回合尾注的注册、计数与取消订阅等。

## 目录结构

```
package.json                   包声明（dsh.bundle.patch 指向 src/cordis.patch.yml）
src/cordis.patch.yml           预设声明：id ck、名称「CK 模式」、插件清单与 persona；根级 ck-config 行
src/index.js                   Host 插件 ck-progress：进度提醒、清单提醒与续跑
src/config.js                  根级插件 ck-config：提供 ckConfig 服务给 ck-progress 读配置
test/ck-progress-selftest.mjs  离线自测
```

## English

CK Mode is a DeepSeek Harness agent preset that makes the model report progress while it works. Tool calls stay on PTC: the model writes a small program that calls tools. After 3 consecutive silent steps it injects a visible progress reminder as a real user message, counts only committed assistant messages, includes an excerpt of the last report, and continues once when the model stops after a report. Install with `github:hjkl950217/dsh-ck-mode`. Requires DSH `>=0.3.0-rc.2 <0.4.0-0`. In dsh-go it declares a `dshGo` manifest with a `turn.note` contribution that shows how many progress reminders CK Mode sent in each turn. MIT licensed.

## License

MIT
