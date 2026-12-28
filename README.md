# dsh-ck-mode

DeepSeek Harness（DSH）的「CK 模式」：一个会话模式（agent preset），让模型干活时边做边说、持续汇报进度。工具调用沿用 PTC 的程序方式。

## 解决什么问题

模型连续调用工具时容易闷头干活，用户看不到进展。CK 模式在提示词和代码两层补上汇报机制：

- **边做边说**：每次调用 `run_code` 前先用 1-2 句中文说明刚确认了什么、这次要做什么；程序内部连续调用不必逐个说。
- **看得见的提醒**：连续沉默达到阈值后，在对话里注入一条真实的用户消息提醒汇报，会话日志也查得到。只统计已提交的响应，中断和失败重试不计；提醒附上次汇报的节选（最多 400 字），要求只讲新增进展。
- **汇报完继续做**：模型只写了汇报、没调工具就停住时，自动补一次继续（默认开启）。
- **清单陈旧提醒**：任务清单有未完成项、又连续多步没更新时，提醒模型整份重发。
- **硬拦截**：连续沉默达到阈值（默认 20 步）时直接拒绝模型本次发起的工具调用；把 `denyAfter` 设为 `0` 可关闭。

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

要求：DSH `>=0.3.0-rc.2 <0.5.0-0`（已适配 0.4.0-rc.1），Node.js `>=20`。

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
| `excerptChars` | `400` | 提醒里引用上次汇报的最大字数 |
| `todoRemindAfter` | `5` | 清单有未完成项且连续多少步没更新时提醒；`0` 表示关闭 |
| `extraInstructions` | `'思考时**必须**使用简体中文!'` | 追加在 CK 模式系统提示词之后的额外指令；`''` 表示不追加 |
| `denialReason` | 内置文案 | 硬拦截时返回给模型的拒绝理由 |

不要写 `- id: ck-progress`：它在预设内部，profile 的 patch 找不到它。

## License

MITNC-1.0（MIT + NO CLAUDE License），全文见 [LICENSE](LICENSE)。
