/**
 * preset-derive 的离线自测：验证 deriveCkPlugins / parsePresetYaml / loadOfficialPtcPlugins /
 * ensureCkPreset 与 config.js 集成能从官方 PTC 清单得到预期的 CK 预设。
 *
 * 数据来源：
 *   - 内置 fixture（始终执行）：贴近真实形状的简化 PTC 清单，含 progress-updates 与 !!js 节点；
 *   - 真实官方清单（需要本机存在 DSH 安装，否则 WAIVED）：
 *     <DSH 安装>/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-web-app/presets/ptc.patch.yml。
 *
 * 用法：node test/preset-derive-selftest.mjs
 */

import fs from 'node:fs'

const { deriveCkPlugins, parsePresetYaml, loadOfficialPtcPlugins, ensureCkPreset, CK_PRESET_META } =
  await import(new URL('../src/preset-derive.js', import.meta.url).href)
const { CK_PERSONA_PREFIX } = await import(new URL('../src/persona.js', import.meta.url).href)

const results = []
const check = (name, ok, detail) => results.push({ name, ok, detail: detail ?? '' })

// 真实官方 PTC 清单位置（本机 DSH 安装目录）；不存在时相关用例 WAIVED。
const REAL_PTC = 'C:/Users/gt/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-web-app/presets/ptc.patch.yml'
const REAL_ANCHOR = 'C:/Users/gt/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json'
const hasReal = (() => { try { return fs.existsSync(REAL_PTC) } catch { return false } })()

// js-yaml 是否可解析：解析不到时，依赖 YAML 解析的用例 WAIVED（不判失败）。
const yamlAvailable = Array.isArray(parsePresetYaml('- id: probe\n  name: p\n'))

// ---- 1. deriveCkPlugins：内置 fixture ----
{
  const fixture = [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'You are a coding agent powered by the {{model}} model.' } },
    { id: 'progress-updates', name: '@deepseek-ai/dsh-progress-updates' },
    { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', disabled: { __jsExpr: "process.platform === 'win32'" } },
    { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem', config: { customSkillDirs: [{ __jsExpr: "process.getBuiltinModule('node:path')" }] } },
    { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
    { id: 'tool-registry-ptc', name: '@deepseek-ai/dsh-tool-registry-ptc' },
    { id: 'present', name: '@deepseek-ai/dsh-tool-present' },
    { id: 'tool-plugin-manager', name: '@deepseek-ai/dsh-plugin-manager/tools', disabled: { __jsExpr: "!ctx.get('profileContext')" } },
    { id: 'tool-plugin-market', name: '@deepseek-ai/dsh-plugin-market/tools', disabled: true },
  ]
  const snapshot = JSON.stringify(fixture)
  const derived = deriveCkPlugins(fixture)
  check('派生：入参未被修改（深拷贝）', JSON.stringify(fixture) === snapshot)
  const persona = derived.find((r) => r.id === 'persona')
  const officialPrefix = fixture[0].config.prefix
  check('派生：persona 前缀替换为 CK 文案',
    persona?.config?.prefix === CK_PERSONA_PREFIX && persona?.name === '@deepseek-ai/dsh-persona'
    && persona?.config?.prefix !== officialPrefix)
  check('派生：CK 前缀含 {{model}} 与中文进度协议',
    CK_PERSONA_PREFIX.includes('{{model}}') && CK_PERSONA_PREFIX.includes('边做边说') && CK_PERSONA_PREFIX.includes('按耗时分档'))
  check('派生：progress-updates 行被移除', !derived.some((r) => r.id === 'progress-updates'))
  const todo = derived.find((r) => r.id === 'tool-todo')
  check('派生：tool-todo 保留 allowParallelInProgress 且关闭官方提醒',
    todo?.config?.allowParallelInProgress === true && todo?.config?.reminder?.enabled === false)
  const regIdx = derived.findIndex((r) => r.id === 'tool-registry-ptc')
  check('派生：ck-progress 紧跟 tool-registry-ptc 之后',
    regIdx >= 0 && derived[regIdx + 1]?.id === 'ck-progress' && derived[regIdx + 1]?.name === 'dsh-ck-mode')
  check('派生：__jsExpr 节点原样保留（tool-bash/skill-filesystem/tool-plugin-manager）',
    JSON.stringify(derived.find((r) => r.id === 'tool-bash')?.disabled) === JSON.stringify({ __jsExpr: "process.platform === 'win32'" })
    && JSON.stringify(derived.find((r) => r.id === 'skill-filesystem')?.config?.customSkillDirs) === JSON.stringify([{ __jsExpr: "process.getBuiltinModule('node:path')" }])
    && JSON.stringify(derived.find((r) => r.id === 'tool-plugin-manager')?.disabled) === JSON.stringify({ __jsExpr: "!ctx.get('profileContext')" }))
  check('派生：其余行 id 与顺序不变',
    JSON.stringify(derived.map((r) => r.id)) === JSON.stringify(['persona', 'agent-instructions', 'tool-bash', 'skill-filesystem', 'tool-todo', 'tool-registry-ptc', 'ck-progress', 'present', 'tool-plugin-manager', 'tool-plugin-market']))
  check('派生：未被改动的行逐字段不变',
    JSON.stringify(derived.find((r) => r.id === 'agent-instructions')) === JSON.stringify(fixture.find((r) => r.id === 'agent-instructions'))
    && JSON.stringify(derived.find((r) => r.id === 'tool-plugin-market')) === JSON.stringify(fixture.find((r) => r.id === 'tool-plugin-market')))
}

// ---- 2. deriveCkPlugins：边界形状 ----
{
  const d1 = deriveCkPlugins([{ id: 'tool-todo', name: 'tt', config: { allowParallelInProgress: true } }])
  check('派生：没有 persona 行时补到最前面',
    d1[0]?.id === 'persona' && d1[0]?.name === '@deepseek-ai/dsh-persona' && d1[0]?.config?.prefix === CK_PERSONA_PREFIX)
  const d2 = deriveCkPlugins([{ id: 'persona', name: 'p', config: { prefix: 'x' } }, { id: 'present', name: 'pr' }])
  check('派生：找不到 tool-registry-ptc 时 ck-progress 追加到末尾',
    d2.at(-1)?.id === 'ck-progress' && d2.at(-1)?.name === 'dsh-ck-mode')
  check('派生：没有 progress-updates 行是 no-op', d2.filter((r) => r.id === 'progress-updates').length === 0)
  check('派生：非数组入参返回空数组', Array.isArray(deriveCkPlugins(undefined)) && deriveCkPlugins(undefined).length === 0)
  const d3 = deriveCkPlugins([{ id: 'tool-todo', name: 'tt' }])
  check('派生：tool-todo 没有 config 时也补 reminder',
    d3.find((r) => r.id === 'tool-todo')?.config?.reminder?.enabled === false)
  const d4 = deriveCkPlugins([{ id: 'persona', name: 'p', order: 1, config: { prefix: 'old', suffix: 'keep' } }])
  check('派生：persona 行上其它字段保留',
    d4[0]?.order === 1 && d4[0]?.config?.suffix === 'keep' && d4[0]?.config?.prefix === CK_PERSONA_PREFIX)
}

// ---- 3. parsePresetYaml：readDocument 形状与完整 patch 文件形状 ----
if (yamlAvailable) {
  const arrayYaml = [
    '- id: persona',
    "  name: '@deepseek-ai/dsh-persona'",
    '  config:',
    '    prefix: You are a coding agent.',
    '- id: tool-bash',
    "  name: '@deepseek-ai/dsh-tool-bash'",
    "  disabled: !!js process.platform === 'win32'",
  ].join('\n')
  const fromArray = parsePresetYaml(arrayYaml)
  check('解析：readDocument 形状（顶层数组）返回 plugins 数组',
    Array.isArray(fromArray) && fromArray.length === 2 && fromArray[0]?.id === 'persona',
    JSON.stringify(fromArray))
  check('解析：!!js 标量解析成 { __jsExpr } 对象',
    JSON.stringify(fromArray?.[1]?.disabled) === JSON.stringify({ __jsExpr: "process.platform === 'win32'" }),
    JSON.stringify(fromArray?.[1]?.disabled))
  const patchYaml = [
    '- insert:',
    "    - id: preset-ptc",
    "      name: '@deepseek-ai/dsh-agent-preset'",
    '      config:',
    '        id: ptc',
    '        order: 3',
    '        plugins:',
    '          - id: tool-todo',
    "            name: '@deepseek-ai/dsh-tool-todo'",
  ].join('\n')
  const fromPatch = parsePresetYaml(patchYaml)
  check('解析：完整 patch 文件形状取 insert[].config.id===ptc 的 plugins',
    Array.isArray(fromPatch) && fromPatch.length === 1 && fromPatch[0]?.id === 'tool-todo',
    JSON.stringify(fromPatch))
  const noPtc = parsePresetYaml('- insert:\n    - id: other\n      config:\n        id: not-ptc\n        plugins: []\n')
  check('解析：没有 ptc 条目时返回 error', !Array.isArray(noPtc) && typeof noPtc.error === 'string', JSON.stringify(noPtc))
  const broken = parsePresetYaml('a:\n\tb: 1\n')
  check('解析：非法 YAML 返回 error 不抛', !Array.isArray(broken) && typeof broken.error === 'string', JSON.stringify(broken))
} else {
  check('解析：js-yaml 不可解析，跳过解析用例', true, 'WAIVED')
}

// ---- 4. loadOfficialPtcPlugins：优先级与降级 ----
{
  const miniYaml = [
    '- id: persona',
    "  name: '@deepseek-ai/dsh-persona'",
    '  config:',
    '    prefix: official prefix',
    '- id: tool-todo',
    "  name: '@deepseek-ai/dsh-tool-todo'",
    '  config:',
    '    allowParallelInProgress: true',
    '- id: tool-registry-ptc',
    "  name: '@deepseek-ai/dsh-tool-registry-ptc'",
  ].join('\n')
  // readDocument 可用时走 readDocument：installAnchor 指向不存在的路径，若回退读文件必失败。
  const ctx1 = {
    get: (n) => (n === 'profileContext' ? { runtimeVersion: '0.4.0-rc.1', installAnchor: 'E:/not-exist/@deepseek-ai/dsh/package.json' } : undefined),
    agentPresets: { readDocument: async (id) => ({ agentPreset: id, content: miniYaml }) },
  }
  if (yamlAvailable) {
    const r1 = await loadOfficialPtcPlugins(ctx1)
    check('加载：readDocument 可用时走 readDocument（不回退文件）',
      r1.source === 'readDocument' && Array.isArray(r1.plugins) && r1.plugins.length === 3,
      JSON.stringify(r1.error ?? r1.source))
  } else {
    check('加载：readDocument 优先级用例（js-yaml 不可解析）', true, 'WAIVED')
  }
  // readDocument 抛错 → 回退安装目录文件（需要真实清单）。
  if (hasReal && yamlAvailable) {
    const ctx2 = {
      get: (n) => (n === 'profileContext' ? { runtimeVersion: '0.4.0-rc.1', installAnchor: REAL_ANCHOR } : undefined),
      agentPresets: { readDocument: async () => { throw new Error('readDocument boom') } },
    }
    const r2 = await loadOfficialPtcPlugins(ctx2)
    check('加载：readDocument 抛错时回退安装目录清单',
      r2.source === 'file' && Array.isArray(r2.plugins) && r2.plugins.length === 27,
      JSON.stringify(r2.error ?? `source=${r2.source} len=${r2.plugins?.length}`))
  } else {
    check('加载：readDocument 抛错回退文件（无真实清单时跳过）', true, 'WAIVED')
  }
  // 两者都失败 → 返回 error，不抛。
  const r3 = await loadOfficialPtcPlugins({ get: () => undefined })
  check('加载：两者都失败返回 error 不抛',
    !Array.isArray(r3) && typeof r3.error === 'string' && r3.error.includes('readDocument'),
    JSON.stringify(r3))
  // readDocument 返回非法内容 → 降级，不抛。
  const r4 = await loadOfficialPtcPlugins({
    get: () => undefined,
    agentPresets: { readDocument: async () => ({ content: 'a:\n\tb: 1\n' }) },
  })
  check('加载：readDocument 内容非法时降级为 error 或文件结果',
    (Array.isArray(r4.plugins) && typeof r4.source === 'string') || (!Array.isArray(r4) && typeof r4.error === 'string'),
    JSON.stringify(r4))
}

// ---- 5. 真实官方 PTC 清单派生（需要本机存在 DSH 安装）----
if (hasReal && yamlAvailable) {
  const realText = fs.readFileSync(REAL_PTC, 'utf8')
  const official = parsePresetYaml(realText)
  check('真实清单：parsePresetYaml 解析 ptc.patch.yml 全文', Array.isArray(official) && official.length === 27, String(official.length ?? official.error))
  if (Array.isArray(official)) {
    const snapshot = JSON.stringify(official)
    const derived = deriveCkPlugins(official)
    check('真实派生：入参未被修改', JSON.stringify(official) === snapshot)
    const persona = derived.find((r) => r.id === 'persona')
    const officialPersona = official.find((r) => r.id === 'persona')
    check('真实派生：persona 前缀被替换（含 {{model}} 与中文协议）',
      persona?.config?.prefix === CK_PERSONA_PREFIX && persona?.config?.prefix !== officialPersona?.config?.prefix
      && String(persona?.config?.prefix).includes('{{model}}') && String(persona?.config?.prefix).includes('边做边说'))
    check('真实派生：progress-updates 行被移除',
      official.some((r) => r.id === 'progress-updates') && !derived.some((r) => r.id === 'progress-updates'))
    const todo = derived.find((r) => r.id === 'tool-todo')
    check('真实派生：tool-todo 保留 allowParallelInProgress 且 reminder.enabled===false',
      todo?.config?.allowParallelInProgress === true && todo?.config?.reminder?.enabled === false)
    const regIdx = derived.findIndex((r) => r.id === 'tool-registry-ptc')
    check('真实派生：ck-progress 紧跟 tool-registry-ptc 之后',
      regIdx >= 0 && derived[regIdx + 1]?.id === 'ck-progress' && derived[regIdx + 1]?.name === 'dsh-ck-mode')
    const expectedIds = official.map((r) => r.id).filter((id) => id !== 'progress-updates')
    expectedIds.splice(expectedIds.indexOf('tool-registry-ptc') + 1, 0, 'ck-progress')
    check('真实派生：其余官方行数量与 id 顺序不变',
      derived.length === 27 && JSON.stringify(derived.map((r) => r.id)) === JSON.stringify(expectedIds),
      JSON.stringify(derived.map((r) => r.id)))
    // persona/tool-todo 是预期被改写的行；progress-updates 是预期被移除的行；其余行必须逐字段保留。
    const changed = new Set(['persona', 'tool-todo', 'progress-updates'])
    check('真实派生：未改动行逐字段保留', official.every((row) => {
      if (changed.has(row.id)) return true
      return JSON.stringify(derived.find((r) => r.id === row.id)) === JSON.stringify(row)
    }))
    const jsOf = (rows, id) => rows.find((r) => r.id === id)
    check('真实派生：4 处 !!js 表达式原样保留（tool-bash/tool-pwsh/skill-filesystem/tool-plugin-manager）',
      JSON.stringify(jsOf(derived, 'tool-bash')?.disabled) === JSON.stringify(jsOf(official, 'tool-bash')?.disabled)
      && JSON.stringify(jsOf(derived, 'tool-pwsh')?.disabled) === JSON.stringify(jsOf(official, 'tool-pwsh')?.disabled)
      && JSON.stringify(jsOf(derived, 'skill-filesystem')?.config?.customSkillDirs) === JSON.stringify(jsOf(official, 'skill-filesystem')?.config?.customSkillDirs)
      && JSON.stringify(jsOf(derived, 'tool-plugin-manager')?.disabled) === JSON.stringify(jsOf(official, 'tool-plugin-manager')?.disabled)
      && [jsOf(derived, 'tool-bash')?.disabled, jsOf(derived, 'tool-pwsh')?.disabled, jsOf(derived, 'tool-plugin-manager')?.disabled]
        .every((d) => d !== null && typeof d === 'object' && typeof d.__jsExpr === 'string')
      && typeof jsOf(derived, 'skill-filesystem')?.config?.customSkillDirs?.[0]?.__jsExpr === 'string')
    check('真实派生：group/isolate 行保留',
      derived.find((r) => r.id === 'planning')?.isolate?.planMode === true
      && derived.find((r) => r.id === 'compaction')?.isolate?.compaction === true
      && Array.isArray(derived.find((r) => r.id === 'planning')?.config))
  }
} else {
  check('真实清单：本机无 DSH 安装或 js-yaml 不可解析，跳过真实派生用例', true, 'WAIVED')
}

// ---- 6. ensureCkPreset：注册、Duplicate 与超范围回退 ----
{
  const fixturePlugins = () => [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'official prefix' } },
    { id: 'progress-updates', name: '@deepseek-ai/dsh-progress-updates' },
    { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
    { id: 'tool-registry-ptc', name: '@deepseek-ai/dsh-tool-registry-ptc' },
  ]
  const makeCtx = (runtimeVersion, installAnchor, registerImpl, warns) => ({
    get: (n) => (n === 'profileContext' ? { runtimeVersion, installAnchor } : undefined),
    logger: { warn: (m) => warns.push(m) },
    agentPresets: { register: registerImpl },
  })
  {
    const registered = []
    const warns = []
    const ctx = makeCtx('0.4.0-rc.1', undefined, async (def) => { registered.push(def); return async () => {} }, warns)
    const result = await ensureCkPreset(ctx, { loadPlugins: async () => ({ plugins: fixturePlugins(), source: 'readDocument' }) })
    check('ensure：范围内注册 ck 派生预设',
      result.registered === true && result.source === 'readDocument' && registered.length === 1
      && registered[0]?.id === 'ck' && registered[0]?.name === 'CK 模式' && registered[0]?.order === 6
      && registered[0]?.description === CK_PRESET_META.description,
      JSON.stringify({ registered: result.registered, source: result.source, error: result.error }))
    const plugins = registered[0]?.plugins ?? []
    check('ensure：注册的 plugins 是派生结果',
      plugins[0]?.id === 'persona' && plugins[0]?.config?.prefix === CK_PERSONA_PREFIX
      && !plugins.some((r) => r.id === 'progress-updates')
      && plugins.find((r) => r.id === 'tool-todo')?.config?.reminder?.enabled === false
      && plugins.at(-1)?.id === 'ck-progress',
      JSON.stringify(plugins.map((r) => r.id)))
    check('ensure：注册成功不告警且返回 unregister', warns.length === 0 && typeof result.unregister === 'function', JSON.stringify(warns))
  }
  {
    const warns = []
    const ctx = makeCtx('0.4.0-rc.1', undefined, async () => { throw new Error('Duplicate agent preset: ck') }, warns)
    const result = await ensureCkPreset(ctx, { loadPlugins: async () => ({ plugins: fixturePlugins(), source: 'file' }) })
    check('ensure：Duplicate 视为已存在不告警',
      result.registered === true && result.duplicate === true && warns.length === 0,
      JSON.stringify({ registered: result.registered, duplicate: result.duplicate, warns }))
  }
  {
    const warns = []
    const ctx = makeCtx('0.4.0-rc.1', undefined, async () => { throw new Error('registry boom') }, warns)
    const result = await ensureCkPreset(ctx, { loadPlugins: async () => ({ plugins: fixturePlugins(), source: 'file' }) })
    check('ensure：CK 和 PTC 都注册失败时不谎报回退成功',
      result.registered === false && String(result.error).includes('registry boom') && warns.length === 1,
      JSON.stringify({ error: result.error, warns }))
  }
  for (const problem of ['注册拒绝', '挂载失败但返回注销函数', '宿主就绪后发现缺少服务', '诊断前卸载', 'PTC 也不可用']) {
    const official = fixturePlugins()
    const history = []
    const warnings = []
    let current
    const ctx = makeCtx('0.4.0-rc.2', undefined, async (definition) => {
      if (current) throw new Error(`Duplicate agent preset: ${definition.id}`)
      const isCk = definition.plugins.some((r) => r.id === 'ck-progress')
      history.push(`注册 ${definition.id} ${isCk ? 'CK' : 'PTC'}`)
      if (isCk && problem === '注册拒绝') throw new Error(problem)
      current = definition
      return async () => { history.push(`注销 ${definition.id}`); current = undefined }
    }, warnings)
    ctx.agentPresets.resolve = async (id) => ({
      id, broken: (problem === 'PTC 也不可用' || current?.plugins.some((r) => r.id === 'ck-progress')) ? problem : undefined,
    })
    let hostReady
    const hostSettled = new Promise((resolve) => { hostReady = resolve })
    if (problem === '宿主就绪后发现缺少服务' || problem === '诊断前卸载') {
      const get = ctx.get
      ctx.get = (n) => n === 'loader' ? { await: () => hostSettled } : get(n)
      ctx.agentPresets.inspectCompositions = () => [{ id: 'ck' }]
    }
    const result = await ensureCkPreset(ctx, { loadPlugins: async () => ({ plugins: official }) })
    if (problem === 'PTC 也不可用') {
      check('ensure：PTC 激活也失败时保留错误并注销坏定义',
        result.registered === false && result.error === problem && current === undefined
        && warnings.some((warning) => warning.includes('PTC 回退失败')), JSON.stringify({ history, warnings }))
      continue
    }
    if (problem === '诊断前卸载') {
      await result.unregister?.()
      hostReady()
      await new Promise((resolve) => setImmediate(resolve))
      check(`ensure：${problem}不会重新注册 PTC`, current === undefined && history.join(',') === '注册 ck CK,注销 ck', JSON.stringify(history))
      continue
    }
    hostReady()
    await new Promise((resolve) => setImmediate(resolve))
    check(`ensure：${problem}时同 id 改用原样 PTC`,
      current?.id === 'ck' && current?.name.includes('PTC 回退') && JSON.stringify(current.plugins) === JSON.stringify(official)
      && history.at(-1) === '注册 ck PTC' && warnings.some((warning) => warning.includes(problem)), JSON.stringify({ history, warnings }))
    await result.unregister?.()
    check(`ensure：${problem}时卸载注销替代预设`, current === undefined, JSON.stringify(history))
  }
  if (yamlAvailable) {
    const registered = []
    const ctx = makeCtx('0.5.0', undefined, async (def) => { registered.push(def); return async () => {} }, [])
    const presets = ctx.agentPresets
    presets.readDocument = async function (id) {
      if (this !== presets || id !== 'ptc') throw new Error('缺少 readDocument 接收者或 id 错误')
      return { content: "- id: tool-registry-ptc\n  name: '@deepseek-ai/dsh-tool-registry-ptc'\n" }
    }
    const result = await ensureCkPreset(ctx)
    check('ensure：新版不依赖安装路径也能从已注册的 PTC 回退',
      result.fallback === true && result.source === 'readDocument' && registered[0]?.id === 'ck'
      && registered[0]?.plugins[0]?.id === 'tool-registry-ptc', JSON.stringify({ result, registered }))
  }
  {
    const warns = []
    const registered = []
    const ctx = makeCtx('0.4.0-rc.1', undefined, async (def) => { registered.push(def); return async () => {} }, warns)
    const result = await ensureCkPreset(ctx, { loadPlugins: async () => ({ error: '清单不可用' }) })
    check('ensure：加载失败时告警且不注册',
      result.registered === false && String(result.error).includes('清单不可用') && registered.length === 0 && warns.length === 1,
      JSON.stringify({ error: result.error, warns }))
  }
  if (hasReal && yamlAvailable) {
    const registered = []
    const warns = []
    const ctx = makeCtx('0.5.0', REAL_ANCHOR, async (def) => { registered.push(def); return async () => {} }, warns)
    const result = await ensureCkPreset(ctx)
    check('ensure：超范围注册 PTC 回退预设（name 含 PTC 回退）',
      result.registered === true && result.fallback === true && registered.length === 1
      && registered[0]?.id === 'ck' && String(registered[0]?.name).includes('PTC 回退')
      && Array.isArray(registered[0]?.plugins) && registered[0].plugins.length === 27,
      JSON.stringify({ registered: result.registered, fallback: result.fallback, error: result.error }))
    check('ensure：回退预设不做派生（保留 progress-updates、无 ck-progress）',
      registered[0]?.plugins?.some((r) => r.id === 'progress-updates') === true
      && !registered[0]?.plugins?.some((r) => r.id === 'ck-progress'))
  } else {
    check('ensure：超范围回退注册（无真实清单时跳过）', true, 'WAIVED')
    check('ensure：回退预设不派生（无真实清单时跳过）', true, 'WAIVED')
  }
  {
    const warns = []
    const ctx = makeCtx('0.5.0', 'E:/not-exist/@deepseek-ai/dsh/package.json', async () => { throw new Error('不应注册') }, warns)
    const result = await ensureCkPreset(ctx)
    check('ensure：超范围清单读不到时告警并返回 registered:false',
      result.registered === false && typeof result.error === 'string' && warns.length === 1,
      JSON.stringify({ error: result.error, warns }))
  }
}

// ---- 7. config.js 集成：范围内注册派生预设；超范围挂提示语并注册回退 ----
{
  const { apply: applyConfig } = await import(new URL('../src/config.js', import.meta.url).href)
  const ptcYaml = [
    '- id: persona',
    "  name: '@deepseek-ai/dsh-persona'",
    '  config:',
    '    prefix: You are a coding agent.',
    '- id: progress-updates',
    "  name: '@deepseek-ai/dsh-progress-updates'",
    '- id: tool-todo',
    "  name: '@deepseek-ai/dsh-tool-todo'",
    '  config:',
    '    allowParallelInProgress: true',
    '- id: tool-registry-ptc',
    "  name: '@deepseek-ai/dsh-tool-registry-ptc'",
  ].join('\n')
  const makeCtx = (runtimeVersion, installAnchor, options = {}) => {
    const state = { registered: [], events: [], provided: [], warns: [], effectDisposer: undefined, unregistered: 0 }
    const agentPresets = {
      async register(def) { state.registered.push(def); return async () => { state.unregistered += 1 } },
    }
    if (typeof options.readDocument === 'function') agentPresets.readDocument = options.readDocument
    const ctx = {
      get: (n) => (n === 'profileContext' ? { runtimeVersion, installAnchor } : undefined),
      provide: (n, v) => { state.provided.push([n, v]) },
      on: (n, fn) => { state.events.push([n, fn]) },
      logger: { warn: (m) => { state.warns.push(m) } },
      agentPresets,
      sessions: { get: () => undefined },
    }
    if (options.effect) ctx.effect = (execute) => { void Promise.resolve(execute()).then((d) => { state.effectDisposer = d }) }
    return { ctx, state }
  }
  const waitUntil = async (cond) => {
    for (let i = 0; i < 50 && !cond(); i += 1) await new Promise((r) => setTimeout(r, 10))
    return cond()
  }
  if (yamlAvailable) {
    const inRange = makeCtx('0.4.0-rc.1', undefined, { readDocument: async () => ({ agentPreset: 'ptc', content: ptcYaml }), effect: true })
    applyConfig(inRange.ctx, { remindAfter: 3 })
    check('config：提供 ckConfig 服务', await waitUntil(() => inRange.state.provided.some(([n]) => n === 'ckConfig')))
    check('config：范围内注册 ck 派生预设（readDocument 来源）',
      await waitUntil(() => inRange.state.registered.length === 1)
      && inRange.state.registered[0]?.id === 'ck' && inRange.state.registered[0]?.name === 'CK 模式'
      && !inRange.state.registered[0]?.plugins.some((r) => r.id === 'progress-updates')
      && inRange.state.registered[0]?.plugins.some((r) => r.id === 'ck-progress')
      && String(inRange.state.registered[0]?.plugins[0]?.config?.prefix).includes('边做边说'),
      JSON.stringify(inRange.state.registered.map((d) => d.id + ':' + (d.plugins?.length ?? 0))))
    check('config：范围内不挂 llm/stream 提示语', !inRange.state.events.some(([n]) => n === 'llm/stream'))
    check('config：范围内无告警', inRange.state.warns.length === 0, JSON.stringify(inRange.state.warns))
    check('config：effect 清理链可用（unregister 已登记，调用即注销）',
      await waitUntil(() => typeof inRange.state.effectDisposer === 'function')
      && (inRange.state.effectDisposer(), inRange.state.unregistered === 1),
      JSON.stringify({ disposer: typeof inRange.state.effectDisposer, unregistered: inRange.state.unregistered }))
  } else {
    check('config：范围内注册用例（js-yaml 不可解析）', true, 'WAIVED')
  }
  if (hasReal && yamlAvailable) {
    const outRange = makeCtx('0.5.0', REAL_ANCHOR)
    applyConfig(outRange.ctx, { remindAfter: 3 })
    check('config：超范围挂上 llm/stream 提示语监听', await waitUntil(() => outRange.state.events.some(([n]) => n === 'llm/stream')))
    check('config：超范围注册 ck 回退预设（PTC 清单）',
      await waitUntil(() => outRange.state.registered.length === 1)
      && outRange.state.registered[0]?.id === 'ck' && String(outRange.state.registered[0]?.name).includes('PTC 回退')
      && outRange.state.registered[0]?.plugins.length === 27,
      JSON.stringify(outRange.state.registered.map((d) => d.id + ':' + (d.plugins?.length ?? 0))))
  } else {
    check('config：超范围挂提示语并注册回退（无真实清单时跳过）', true, 'WAIVED')
  }
}

// ---- 输出 ----
const failed = results.filter((r) => !r.ok)
for (const r of results) {
  if (!r.ok) process.stdout.write(`FAIL  ${r.name}${r.detail ? ' :: ' + r.detail : ''}\n`)
  else if (r.detail === 'WAIVED') process.stdout.write(`WAIVED  ${r.name}\n`)
}
process.stdout.write(`\n${results.length - failed.length}/${results.length} passed\n`)
if (failed.length > 0) process.exitCode = 1
