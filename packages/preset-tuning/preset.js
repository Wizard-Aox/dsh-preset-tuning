/**
 * dsh-preset-tuning —— 按 preset 裁剪「模型所见」
 *
 * 这个插件做两件事，都围绕「模型在这个会话里能看到什么」：
 *
 *   1. 工具过滤：把匹配到的工具从当前会话隐藏（schema 与调用一并消失）
 *   2. 提示词注入：往系统提示词里追加一个段落
 *
 * 两者都可以按 preset 自由配置——同一份插件，挂在哪个 preset 就只影响那个 preset。
 *
 * ── 规则从哪来（两个来源，后者优先）────────────────────────────────────────
 *
 *   1. 本行 config.tools            —— 内联默认值，写在 preset YAML 里
 *   2. Host 服务 tuningRegistry     —— 按 config.key 从 $DSH_HOME/preset-tuning.json 取
 *
 * 为什么要有第二个来源：内联规则属于「组合」，而组合在会话创建时就被钉住了，
 * 改它要等新会话或重启。走 Host 服务的规则是运行时状态，改了能立刻重新施加到
 * 所有活着的会话上（撤销旧掩码 → 施加新掩码）。
 *
 * 提示词段落仍然只从内联配置读取：段落是组合的一部分，且很少改。
 *
 * ── 为什么能过滤到别的插件注册的工具 ────────────────────────────────────────
 *
 * dsh-tools 的 `view(scope)` 把 `restrictableNames` 算成「全局工具 + 所有祖先
 * 作用域的工具」，只有「查看者自己那一层」的注册豁免。preset 作用域正是 agent
 * 作用域的祖先，所以在 agent 作用域里调用 restrict() 就能遮蔽 preset 里的工具
 * （包括 mcp-client 注册的 mcp__<server>__* 和普通工具行）。
 *
 * 但反过来不行：在 preset 作用域自己调 restrict() 会报「unknown global tool」，
 * 因为 preset 自己的注册不在它的 restrictableNames 里。所以必须等 agent 建好。
 *
 * ── 为什么不用 schemastery 声明 Config ──────────────────────────────────────
 *
 * DSH 的 resolveConfig 只要看到导出的 Config 就会调它做校验。而插件可能放在没有
 * node_modules 的目录里（profile 目录、$DSH_HOME/plugins），import 不了 schema 库。
 * 所以配置在这里手工归一化，放在 apply() 内部做。
 *
 * ── 安全约束（必须遵守） ────────────────────────────────────────────────────
 *
 * `agent/created` 是 serial 事件，监听器抛异常会直接导致会话创建失败。而
 * restrict() 对未知工具名会抛错。所以：
 *   - 先用已知工具名求交集，只对真实存在的名字调用 restrict()
 *   - 全部逻辑包在 try/catch 里，任何异常降级为日志，绝不外抛
 */

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

import { UNCLASSIFIED, buildExact, classify, loadOwners } from './owners.js'

/**
 * 从 DSH 安装位置解析 `@deepseek-ai/dsh-tools`，取出 `defineTool`。
 *
 * 为什么不能直接 import：本插件装在 profile 的 node_modules 里，而
 * `@deepseek-ai/dsh-tools` 只存在于 dsh 自己的嵌套依赖中，profile 那一层看不到。
 * 用 dsh 的入口文件（`process.argv[1]`）作解析基准才找得到——和 memory-prompt
 * 取 `@deepseek-ai/dsh-llm` 是同一个手法。
 *
 * @returns {Promise<Function | undefined>} defineTool，解析不到时为 undefined。
 */
async function loadDefineTool() {
  try {
    const anchor = typeof process.argv[1] === 'string' ? process.argv[1] : import.meta.url
    const resolved = createRequire(anchor).resolve('@deepseek-ai/dsh-tools')
    const mod = await import(pathToFileURL(resolved).href)
    return typeof mod.defineTool === 'function' ? mod.defineTool : undefined
  } catch {
    return undefined
  }
}

/** Loader 诊断里显示的插件名。 */
const name = 'dsh-preset-tuning'

/** 依赖的服务：提示词注册表 + 工具注册表。tuningRegistry 走可选注入。 */
const inject = ['systemPrompt', 'tools']

/** 段落默认顺序。第一方段落：identity −1000、persona 0、后缀 10200。 */
const DEFAULT_SECTION_ORDER = 700

/**
 * 工具可用性说明的段落名。
 *
 * 这是**自动生成**的段落。组合里如果还手写着同名段落，同层重复名字会让
 * section 注册直接抛错——所以 home patch 里那段手写文本必须删掉。
 */
const NOTICE_SECTION = 'preset-tuning:notice'

/**
 * 把一个值规范成字符串数组。
 * @param {unknown} value - 原始配置值。
 * @param {string} label - 报错时用的字段路径。
 * @returns {string[]} 规范化后的数组。
 */
function asStringArray(value, label) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new TypeError(`dsh-preset-tuning: config.${label} 必须是字符串数组`)
  }
  return value.map((item, index) => {
    if (typeof item !== 'string' || item.length === 0) {
      throw new TypeError(`dsh-preset-tuning: config.${label}[${index}] 必须是非空字符串`)
    }
    return item
  })
}

/**
 * 把 glob 模式编译成正则。只支持 `*`（任意字符）和 `?`（单个字符），
 * 其余字符按字面量转义——工具名里本来就有 `_` 和 `-`，不需要字符类。
 * @param {string} pattern - 例如 `mcp__notion__*`。
 * @returns {RegExp} 锚定到整串的正则。
 */
function globToRegExp(pattern) {
  let source = '^'
  for (const char of pattern) {
    if (char === '*') source += '.*'
    else if (char === '?') source += '.'
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`${source}$`)
}

/**
 * 归一化「工具规则」这一小段配置。
 * @param {unknown} raw - `{ deny, allow, except, sources, dryRun }` 的原始形状。
 * @param {string} label - 报错时用的字段前缀。
 * @returns {{deny: string[], allow: string[], except: string[], sources: Record<string, 'on'|'off'>, dryRun: boolean}}
 */
function normalizeTools(raw, label) {
  const value = raw ?? {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`dsh-preset-tuning: ${label} 必须是对象`)
  }
  return {
    deny: asStringArray(value.deny, `${label}.deny`),
    allow: asStringArray(value.allow, `${label}.allow`),
    // 例外：即使被 deny 匹配到也保留。让界面能表达「整组关掉，但留这两个」，
    // 而不必把整组的 glob 拆散成一个个精确名字。
    except: asStringArray(value.except, `${label}.except`),
    // 来源级三态：{ <来源 id>: 'on' | 'off' }。缺省 = 常规，按逐个工具算。
    // 'off' 把该来源全部工具压掉，'on' 把它们全部放出来——两者都不改动
    // deny/allow/except，所以切回常规时逐个工具的记忆原样还在。
    sources: normalizeSources(value.sources, `${label}.sources`),
    // 试运行：只算账不落刀，用来验证规则匹配是否符合预期。
    dryRun: value.dryRun === true,
  }
}

/**
 * 归一化来源级三态。只接受 'on' / 'off'，其它值（含 'inherit'）一律丢弃，
 * 因为「没有这一条」就是常规状态——不必显式写出来。
 * @param {unknown} raw - 原始形状。
 * @param {string} label - 报错时用的字段前缀。
 * @returns {Record<string, 'on'|'off'>}
 */
function normalizeSources(raw, label) {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(`dsh-preset-tuning: ${label} 必须是对象`)
  }
  const out = {}
  for (const [sourceId, state] of Object.entries(raw)) {
    if (state !== 'on' && state !== 'off') continue
    const id = String(sourceId).trim()
    if (id.length > 0) out[id] = state
  }
  return out
}

/**
 * 归一化并校验一整份配置。
 * @param {unknown} raw - Loader 传来的原始配置。
 * @returns {object} 归一化后的配置。
 */
function normalizeConfig(raw) {
  const value = raw ?? {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('dsh-preset-tuning: config 必须是对象')
  }

  const promptsRaw = value.prompts ?? {}
  if (typeof promptsRaw !== 'object' || Array.isArray(promptsRaw)) {
    throw new TypeError('dsh-preset-tuning: config.prompts 必须是对象')
  }

  const sectionsRaw = promptsRaw.sections ?? []
  if (!Array.isArray(sectionsRaw)) {
    throw new TypeError('dsh-preset-tuning: config.prompts.sections 必须是数组')
  }

  const key = value.key
  if (key !== undefined && (typeof key !== 'string' || key.length === 0)) {
    throw new TypeError('dsh-preset-tuning: config.key 必须是非空字符串')
  }

  const sections = sectionsRaw.map((section, index) => {
    const at = `config.prompts.sections[${index}]`
    if (typeof section !== 'object' || section === null) {
      throw new TypeError(`dsh-preset-tuning: ${at} 必须是对象`)
    }
    const { name: sectionName, text, order, interpolate } = section
    if (typeof sectionName !== 'string' || sectionName.length === 0) {
      throw new TypeError(`dsh-preset-tuning: ${at}.name 必须是非空字符串`)
    }
    if (typeof text !== 'string') {
      throw new TypeError(`dsh-preset-tuning: ${at}.text 必须是字符串`)
    }
    const resolvedOrder = order ?? DEFAULT_SECTION_ORDER
    if (typeof resolvedOrder !== 'number' || !Number.isFinite(resolvedOrder)) {
      throw new TypeError(`dsh-preset-tuning: ${at}.order 必须是有限数字`)
    }
    if (interpolate !== undefined && typeof interpolate !== 'boolean') {
      throw new TypeError(`dsh-preset-tuning: ${at}.interpolate 必须是布尔值`)
    }
    return {
      name: sectionName,
      order: resolvedOrder,
      text,
      // 默认关闭插值：段落是给模型看的散文，不是模板。一旦文本里出现字面
      // `{{xxx}}`，严格插值会抛错并拖垮整个系统提示词组装。
      interpolate: interpolate ?? false,
    }
  })

  const skillsRaw = value.skills ?? {}
  if (typeof skillsRaw !== 'object' || Array.isArray(skillsRaw)) {
    throw new TypeError('dsh-preset-tuning: config.skills 必须是对象')
  }

  return {
    key,
    tools: normalizeTools(value.tools, 'config.tools'),
    skills: { deny: asStringArray(skillsRaw.deny, 'config.skills.deny') },
    prompts: { sections },
  }
}

/**
 * 取得一个 agent 当前能看到的全部工具名（遮蔽前）。
 *
 * DSH 0.3.0 起 `view(scope)` 和 `schemas(scope)` 都已移除。
 * 新接口 `names(scope)` 返回 `{ restrictable: Set, known: Set }`——
 * `known` = 继承层（全局 + 祖先作用域）∪ 自身作用域，正是遮蔽前的全集。
 * 旧的两个分支留作 0.2.x 兼容。
 *
 * @param {object} tools - 工具注册表服务。
 * @param {object} agent - 作用域键（agent 对象本身）。
 * @returns {string[]} 工具名列表。
 */
function knownToolNames(tools, agent) {
  try {
    if (typeof tools.names === 'function') {
      const result = tools.names(agent)
      if (result !== undefined && result !== null && result.known !== undefined) {
        return [...result.known]
      }
    }
  } catch {
    // 新接口不可用时继续尝试旧接口。
  }
  try {
    if (typeof tools.view === 'function') {
      const view = tools.view(agent)
      if (view !== undefined && view.knownNames !== undefined) {
        return [...view.knownNames]
      }
    }
  } catch {
    // 内部方法不可用时静默降级。
  }
  try {
    if (typeof tools.schemas === 'function') {
      const schemas = tools.schemas(agent)
      if (Array.isArray(schemas)) return schemas.map((entry) => entry.name)
    }
  } catch {
    // 同上。
  }
  return []
}

/**
 * 把一组 glob 规则编译成匹配器。
 * @param {object} rules - 归一化后的工具规则。
 * @returns {{deny: RegExp[], allow: RegExp[]}} 编译结果。
 */function compileRules(rules) {
  return {
    deny: rules.deny.map(globToRegExp),
    allow: rules.allow.map(globToRegExp),
    except: (rules.except ?? []).map(globToRegExp),
  }
}

/**
 * 从技能指令文件路径反推它属于哪个包。
 * 形如 …/node_modules/@tt-a1i/archify-dsh/skills/archify/SKILL.md → "@tt-a1i/archify-dsh"。
 * 项目内或用户目录的技能没有 node_modules 段，返回 undefined，由调用方回落到 provider。
 * @param {string | undefined} filePath - 技能指令文件的绝对路径。
 * @returns {string | undefined} 包名，推不出来时为 undefined。
 */
function packageFromPath(filePath) {
  if (typeof filePath !== 'string') return undefined
  const marker = 'node_modules'
  const at = filePath.lastIndexOf(marker)
  if (at < 0) return undefined
  const segments = filePath.slice(at + marker.length + 1).split(/[\\/]/)
  const first = segments[0]
  if (first === undefined || first.length === 0) return undefined
  if (first.startsWith('@')) return segments[1] === undefined ? undefined : `${first}/${segments[1]}`
  return first
}

/**
 * 挂载入口。
 * @param {object} ctx - preset 作用域上下文。
 * @param {unknown} rawConfig - Loader 配置。
 */
async function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)

  // 管理工具需要 defineTool（在 DSH 的嵌套依赖里）。拿不到就只退化成纯过滤器，
  // 并明确告警——静默少两个工具比报错更难查。
  const defineTool = await loadDefineTool()
  if (defineTool === undefined) {
    ctx.logger.warn('dsh-preset-tuning: 解析不到 @deepseek-ai/dsh-tools，tools_list / tools_set 未注册')
  }

  // ── 提示词注入 ────────────────────────────────────────────────────────────
  // 注册在 preset 作用域，该 preset 的所有会话都会继承这些段落。
  // 只来自内联配置：段落是组合的一部分，且很少改。
  for (const section of config.prompts.sections) {
    ctx.effect(
      () =>
        ctx.systemPrompt.section({
          name: section.name,
          order: section.order,
          text: section.text,
          interpolate: section.interpolate,
        }),
      `dsh-preset-tuning.section(${section.name})`,
    )
  }

  // ── 技能隐藏 ──────────────────────────────────────────────────────────────
  // 技能注册表没有 tools.restrict() 那样的排除接口，只有分层遮蔽：更近的作用域
  // 遮蔽更远的同名技能。所以在 preset 层注册一个同名"影子"，把调用策略全关，
  // 真正的那个被挡住、影子自己也不进模型目录——净效果是只对本 preset 不可见。
  let skillDeny = config.skills.deny
  let shadowDisposers = []

  function applySkillShadows() {
    for (const dispose of shadowDisposers) {
      try {
        dispose()
      } catch {
        // 已失效的撤销函数忽略即可。
      }
    }
    shadowDisposers = []
    if (skillDeny.length === 0) return

    // 用 ctx.get 而不是 ctx.skills：前者在服务缺席时返回 undefined，
    // 不会像属性访问那样抛「without inject」。
    const skills = ctx.get('skills')
    if (skills === undefined || typeof skills.register !== 'function') {
      ctx.logger.warn('dsh-preset-tuning: 找不到 skills 服务，技能隐藏规则未生效')
      return
    }

    for (const skillName of skillDeny) {
      try {
        shadowDisposers.push(
          skills.register({
            name: skillName,
            description: '（本 preset 中已隐藏）',
            content: `该技能在 preset "${config.key ?? '当前 preset'}" 中被隐藏。`,
            source: 'runtime',
            invocation: { modelInvocable: false, userInvocable: false },
          }),
        )
      } catch (error) {
        ctx.logger.warn(`dsh-preset-tuning: 注册技能影子 "${skillName}" 失败：${String(error)}`)
      }
    }
    ctx.logger.info(`dsh-preset-tuning: 已注册 ${shadowDisposers.length} 个技能影子`)
  }

  applySkillShadows()

  // ── 工具过滤 ──────────────────────────────────────────────────────────────
  // 见过并处理过的 agent。值里保存当前掩码的撤销函数，改规则时先撤销再重算。
  /** @type {Map<object, { dispose?: () => void }>} */
  const seen = new Map()

  let rules = config.tools
  let matchers = compileRules(rules)
  /**
   * 最近一次算出来的「遮蔽前」工具全集。
   * 用来向 Host 服务上报本预设的工具清单——必须是遮蔽前的，
   * 否则自己下的 deny 规则会让被隐藏的工具看起来像"失效"。
   */
  let lastKnownTools = []
  /**
   * 最近一次算出来的「最终隐藏」集合（遮蔽之后）。
   *
   * 和 lastKnownTools 互补：那个答「存在哪些工具」，这个答「其中哪些看不见」。
   * 两个用途——拼工具可用性说明；让 tools_list 能区分「关着」与「根本不存在」。
   */
  let lastHidden = []
  /** lastHidden 的 Set 形式，查表用。 */
  let lastHiddenSet = new Set()
  /**
   * 最近一次算出来的「实际开着」集合。
   *
   * 上报给 Host 服务的基线侧，用来算「非手动启用」——也就是哪些工具是
   * Agent 自己开的，不是人点开的。
   */
  let lastEnabled = []
  /**
   * 最近一次采集到的技能清单。注册表本身就给出 provider 与 source，
   * 所以技能的归属可以完全自动，不需要手工映射表。
   */
  let lastKnownSkills = []
  /** 最近一个会话的 agent；清单现采时要用它的作用域去读工具与技能。 */
  let lastAgent = null

  /**
   * tuningRegistry 服务。没配 `config.key`、或服务缺席时为 null。
   *
   * 在 apply 顶层就声明、由下面的 `ctx.inject` 赋值，是为了让 `tools_set` 能在
   * apply 期间就注册好（工具注册必须早于任何 agent 创建），而不是等异步注入
   * 完成——那会留下一个「会话已经建好但工具还没挂上」的窗口。
   */
  let registryService = null

  // ── 工具可用性说明（自动生成）──────────────────────────────────────────────
  //
  // 不再手写清单。按「当前实际隐藏了哪些工具、分属哪些来源」生成，规则一变
  // 文本跟着变，所以不会出现「说关了日历、其实早就开了」这种假话。
  //
  // 隐藏数为 0 时返回空串——DSH 会把空段落丢掉，整段自动消失。
  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: NOTICE_SECTION,
        order: DEFAULT_SECTION_ORDER,
        text: (assembly) => noticeText(assembly?.agent),
        interpolate: false,
      }),
    'dsh-preset-tuning.notice()',
  )

  /**
   * 生成工具可用性说明。
   *
   * 粒度是「来源整组 + 计数」，不逐个列名字——几十行工具名单塞进系统提示词
   * 太贵，需要具体名字时 Agent 自己调 tools_list。
   *
   * @param agent - 求值时的 agent；拿不到就退回最后一次算出的全局值。
   * @returns 说明文本；没有隐藏工具时为空串。
   */
  function noticeText(agent) {
    const entry = agent === undefined || agent === null ? undefined : seen.get(agent)
    const hidden = entry?.hidden ?? lastHidden
    if (hidden.length === 0) return ''

    const known = entry?.known ?? lastKnownTools
    const hiddenSet = new Set(hidden)

    let owners
    let exact
    try {
      owners = loadOwners()
      exact = buildExact(owners)
    } catch {
      // 归属表读不到不该让整段消失，退化成不分组的一句话。
      owners = { groups: [], generated: {} }
      exact = new Map()
    }

    // 每个来源的「禁用数 / 总数」。要逐个工具走一遍 known——
    // 只看 hidden 算不出分母，而没有分母就分不清「整组关了」和「关了俩」。
    const perSource = new Map()
    for (const toolName of known) {
      const group = classify(toolName, owners, exact)
      const label = String(group.label ?? group.id)
      let bucket = perSource.get(label)
      if (bucket === undefined) {
        bucket = { total: 0, hidden: 0 }
        perSource.set(label, bucket)
      }
      bucket.total += 1
      if (hiddenSet.has(toolName)) bucket.hidden += 1
    }

    // 只列被删减过的组。数字是**还开着多少 / 该组总数**——「0/274」一眼
    // 就知道整组关了，「55/77」一眼知道还留了五十五个。按可用数降序，
    // 剩得多的在前、全关的沉到最后。
    const trimmedGroups = [...perSource].filter(([, bucket]) => bucket.hidden > 0)
    trimmedGroups.sort(
      (left, right) => right[1].total - right[1].hidden - (left[1].total - left[1].hidden),
    )
    const parts = trimmedGroups
      .map(([label, bucket]) => `${label} ${bucket.total - bucket.hidden}/${bucket.total}`)
      .join('、')

    // 没列出来的组要**明说**一句「未改动」。
    // 不写这句，读者分不清是「其余都完整」还是「漏列了」；写了就是断言，
    // 覆盖所有没出现的组。而且这个数字自动跟着变，不会说谎。
    // 这一句换来的是省掉二十多个 `(N/N)` —— 那些占总篇幅八成、信息量为零。
    const untouched = perSource.size - trimmedGroups.length
    const rest = untouched > 0 ? `；其余 ${untouched} 组未改动` : ''

    const total = known.length
    const available = total - hidden.length

    // 管理工具自己被关掉时，模型没法自救，得有人说一句。
    const manageGone = hiddenSet.has('tools_set')
    const tail = manageGone ? '\n（管理工具已关闭，需要术在「能力调优」页恢复）' : ''

    return `# 工具可用性说明\n\n可用工具（${available}/${total}）\n已删减：${parts}${rest}${tail}`
  }

  // ── 管理工具 ──────────────────────────────────────────────────────────────
  //
  // 注册在 preset 作用域，所以它们和普通工具一样受 restrict 管：术想把 Agent
  // 的管理权收掉，把名字写进 deny 即可（或者用 sources 整组关掉），不需要另
  // 一套权限系统。
  //
  // 注意 tools_set 改的是 rules.json，**全局**——Agent 一改，别的会话也跟着变。
  // 这是「永久」语义的必然结果，不是 bug。
  if (defineTool !== undefined) {
    registerManagementTools(defineTool)
  }

  /**
   * 注册 tools_list / tools_set。
   * @param defineToolFn - 从 DSH 解析到的 defineTool。
   */
  function registerManagementTools(defineToolFn) {
    /** 当前所有工具名（遮蔽前）与隐藏集合，按 agent 取，取不到用全局值。 */
    const viewFor = (agent) => {
      const entry = agent === undefined || agent === null ? undefined : seen.get(agent)
      return {
        known: entry?.known ?? lastKnownTools,
        hidden: new Set(entry?.hidden ?? lastHidden),
      }
    }

    /** 归属表；读不到就返回空，调用方按「未归类」处理。 */
    const ownerIndex = () => {
      try {
        const owners = loadOwners()
        return { owners, exact: buildExact(owners) }
      } catch {
        return undefined
      }
    }

    /**
     * 把「来源」参数规范化成 `rules.sources` 里的键。
     *
     * `tools_set` 的 source 既接受 id（`"mcp:rea"`）也接受 label（`"rea"`）——
     * `tools_list` 两个都返回，Agent 看到什么就能直接用哪个，不用记两套名字。
     *
     * 但**写进 sources 的键必须是 id**：预设侧查的是 `sources[classify().id]`，
     * 写成 label 不会报错，只是永远不生效——这类静默失败最难查。
     *
     * @param input - 模型给的来源标识。
     * @param agent - 当前 agent，用来取它的工具清单。
     * @returns 规范化后的 id；都匹配不上时原样返回（该来源可能还没有任何工具）。
     */
    const resolveSourceId = (input, agent) => {
      const index = ownerIndex()
      if (index === undefined) return input
      const { known } = viewFor(agent)
      for (const toolName of known) {
        const group = classify(toolName, index.owners, index.exact)
        if (group.id === input) return group.id
        if (String(group.label) === input) return group.id
      }
      return input
    }

    ctx.effect(
      () =>
        ctx.tools.register(
          defineToolFn({
            name: 'tools_list',
            description:
              '列出工具及其启停状态，包含当前被隐藏、模型看不到的那些。需要知道自己有哪些能力被关掉时用它；具体到某个工具名后再用 tools_set 打开。',
            parameters: {
              filter: {
                type: 'string',
                enum: ['all', 'enabled', 'disabled'],
                description: 'all（默认）列全部；enabled 只列开着的；disabled 只列关着的。',
              },
              source: {
                type: 'string',
                description: '只列某个来源，例如 "mcp:notion"、包名或 "未归类"。',
              },
            },
            output: {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  total: { type: 'integer', required: true },
                  enabled: { type: 'integer', required: true },
                  hidden: { type: 'integer', required: true },
                  sources: {
                    type: 'array',
                    required: true,
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        id: { type: 'string', required: true },
                        label: { type: 'string', required: true },
                        mode: { type: 'string', required: true },
                        enabled: { type: 'integer', required: true },
                        hidden: { type: 'integer', required: true },
                      },
                    },
                  },
                  tools: {
                    type: 'array',
                    required: true,
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        name: { type: 'string', required: true },
                        source: { type: 'string', required: true },
                        enabled: { type: 'boolean', required: true },
                        base: { type: 'string', required: true },
                      },
                    },
                  },
                  manageAvailable: { type: 'boolean', required: true },
                },
              },
              render: (_args, value) => [
                {
                  type: 'text',
                  text:
                    `${value.total} 个工具：${value.enabled} 个启用、${value.hidden} 个关闭。\n` +
                    value.sources
                      .map((s) => `- ${s.label}（${s.id}，${s.mode}）：${s.enabled} 开 / ${s.hidden} 关`)
                      .join('\n') +
                    (value.manageAvailable
                      ? '\n\n用 tools_set 打开或关闭具体工具。'
                      : '\n\n管理工具本身被关掉了，需要术在界面恢复。'),
                },
              ],
            },
            execute(args, exec) {
              const index = ownerIndex()
              const { known, hidden } = viewFor(exec.agent)
              if (known.length === 0) {
                throw new Error('tools_list: 这个会话还没有采到工具清单（需要一次工具可见的步骤）')
              }
              const modeOf = (sourceId) => {
                const state = (rules.sources ?? {})[sourceId]
                return state === 'on' ? 'all' : state === 'off' ? 'none' : 'inherit'
              }
              const filter = typeof args.filter === 'string' ? args.filter : 'all'
              const only = typeof args.source === 'string' && args.source.length > 0 ? args.source : undefined

              const rows = []
              for (const toolName of [...known].sort()) {
                const group = index === undefined ? { id: UNCLASSIFIED.id, label: '未归类' } : classify(toolName, index.owners, index.exact)
                const isEnabled = !hidden.has(toolName)
                if (filter === 'enabled' && !isEnabled) continue
                if (filter === 'disabled' && isEnabled) continue
                if (only !== undefined && group.id !== only && group.label !== only) continue
                rows.push({ name: toolName, source: group.id, label: String(group.label ?? group.id), enabled: isEnabled })
              }

              const sourceMap = new Map()
              for (const row of rows) {
                if (!sourceMap.has(row.source)) {
                  sourceMap.set(row.source, {
                    id: row.source,
                    label: row.label,
                    mode: modeOf(row.source),
                    enabled: 0,
                    hidden: 0,
                  })
                }
                const bucket = sourceMap.get(row.source)
                if (row.enabled) bucket.enabled += 1
                else bucket.hidden += 1
              }

              return Promise.resolve({
                total: rows.length,
                enabled: rows.filter((row) => row.enabled).length,
                hidden: rows.filter((row) => !row.enabled).length,
                sources: [...sourceMap.values()].sort((left, right) => right.enabled + right.hidden - (left.enabled + left.hidden)),
                tools: rows.map((row) => ({
                  name: row.name,
                  source: row.source,
                  enabled: row.enabled,
                  base: modeOf(row.source),
                })),
                manageAvailable: !hidden.has('tools_set'),
              })
            },
            presentCall: (args) => ({
              card: 'generic',
              title: 'List tools',
              kind: 'read',
              rawInput: args,
            }),
          }),
        ),
      'dsh-preset-tuning.tool(tools_list)',
    )

    ctx.effect(
      () =>
        ctx.tools.register(
          defineToolFn({
            name: 'tools_set',
            description:
              '开关工具。传 tool + enabled 控制单个工具，传 source + mode 控制整组。单个工具只在来源处于 inherit（单选）模式时有效——整组被设成 all 或 none 时，逐个开关没有意义。改动写进全局规则，永久生效。',
            parameters: {
              tool: {
                type: 'string',
                description: '具体工具名，例如 "mcp__notion__notion-create-pages"。',
              },
              enabled: {
                type: 'boolean',
                description: 'true 打开，false 关闭。',
              },
              source: {
                type: 'string',
                description: '来源 id，例如 "mcp:notion"。与 mode 一起用。',
              },
              mode: {
                type: 'string',
                enum: ['all', 'none', 'inherit'],
                description: 'all 整组启用，none 整组关闭，inherit 回到单选（逐个工具算）。',
              },
            },
            output: {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  ok: { type: 'boolean', required: true },
                  target: { type: 'string', required: true },
                  mode: { type: 'string', required: true },
                  detail: { type: 'string', required: true },
                },
              },
              render: (_args, value) => [{ type: 'text', text: value.detail }],
            },
            execute(args, exec) {
              if (registryService === null) {
                throw new Error('tools_set: 这个 preset 没有配置规则键（config.key），改动无处持久化')
              }
              const isSourceMode = typeof args.source === 'string' && args.source.length > 0
              const isToolMode = typeof args.tool === 'string' && args.tool.length > 0

              if (!isSourceMode && !isToolMode) {
                throw new Error('tools_set: 要么传 tool + enabled，要么传 source + mode')
              }

              // 形状坑（踩过一次）：`setRules` 收的是**整个 key 的规则**
              // `{ tools, skills }`，不是 tools 对象本身。传错会把 rules.json
              // 写成扁平的结构，读取侧 `next?.tools === undefined` 于是判定
              // 「没配规则」、退回内联默认值——表现就是 sources 里的整组开关
              //（比如 rea: off）凭空失效，两百多个工具全部冒出来。
              //
              // 所以必须从 registry 取完整规则，只替换 tools 这一层。
              const full = registryService.getRules(config.key) ?? {}
              const currentTools = full.tools ?? rules
              const next = {
                ...currentTools,
                deny: [...(currentTools.deny ?? [])],
                allow: [...(currentTools.allow ?? [])],
                except: [...(currentTools.except ?? [])],
                sources: { ...(currentTools.sources ?? {}) },
              }

              // ── 整组 ────────────────────────────────────────────────────
              if (isSourceMode) {
                const mode = args.mode
                if (mode !== 'all' && mode !== 'none' && mode !== 'inherit') {
                  throw new Error('tools_set: 传 source 时必须同时给 mode（all / none / inherit）')
                }
                // source 既接受 id（"mcp:rea"）也接受 label（"rea"）。
                // 但 sources 里的键**必须**是 id——预设侧查的是
                // `sources[classify(tool).id]`，写成 label 会静默不生效。
                const sourceId = resolveSourceId(args.source, exec.agent)
                if (mode === 'inherit') delete next.sources[sourceId]
                else next.sources[sourceId] = mode === 'all' ? 'on' : 'off'
                const { persisted } = registryService.setRules(config.key, { ...full, tools: next, skills: full.skills ?? { deny: skillDeny } })
                return Promise.resolve({
                  ok: true,
                  target: sourceId,
                  mode,
                  detail: `来源 ${sourceId} 已设为 ${mode}${persisted ? '' : '（仅内存，未能写盘）'}。整组模式下逐个工具开关无效。`,
                })
              }

              // ── 单个工具 ────────────────────────────────────────────────
              const toolName = args.tool
              if (typeof args.enabled !== 'boolean') {
                throw new Error('tools_set: 传 tool 时必须同时给 enabled（true / false）')
              }
              const { known, hidden } = viewFor(exec.agent)
              if (!known.includes(toolName)) {
                throw new Error(`tools_set: 不认识工具 "${toolName}"，先用 tools_list 查准确名字`)
              }
              const index = ownerIndex()
              const group = index === undefined
                ? { id: UNCLASSIFIED.id }
                : classify(toolName, index.owners, index.exact)
              const sourceMode = (next.sources ?? {})[group.id]
              if (sourceMode === 'on' || sourceMode === 'off') {
                throw new Error(
                  `tools_set: 来源 ${group.id} 正处在整组模式（${sourceMode === 'on' ? 'all' : 'none'}），` +
                    '单个工具开关不会生效。先把它设回 inherit（单选），再逐个调。',
                )
              }

              const currentlyEnabled = !hidden.has(toolName)
              if (args.enabled === currentlyEnabled) {
                return Promise.resolve({
                  ok: true,
                  target: toolName,
                  mode: 'tool',
                  detail: `${toolName} 本来就是${currentlyEnabled ? '开' : '关'}着的，没有改动。`,
                })
              }

              if (args.enabled) {
                // 打开：加进 except（即使被某条 deny glob 匹配也保留），
                // 同时去掉恰好写了它精确名的 deny 条目。
                if (!next.except.includes(toolName)) next.except.push(toolName)
                next.deny = next.deny.filter((pattern) => pattern !== toolName)
              } else {
                // 关闭：写精确名进 deny，并从 except 移除（否则会被它救回来）。
                next.except = next.except.filter((pattern) => pattern !== toolName)
                if (!next.deny.includes(toolName)) next.deny.push(toolName)
              }

              const { persisted } = registryService.setRules(config.key, { ...full, tools: next, skills: full.skills ?? { deny: skillDeny } })
              return Promise.resolve({
                ok: true,
                target: toolName,
                mode: 'tool',
                detail: `${toolName} 已${args.enabled ? '打开' : '关闭'}${persisted ? '' : '（仅内存，未能写盘）'}。`,
              })
            },
            presentCall: (args) => ({
              card: 'generic',
              title: 'Set tool state',
              kind: 'other',
              rawInput: args,
            }),
          }),
        ),
      'dsh-preset-tuning.tool(tools_set)',
    )
  }

  /**
   * 为一个 agent 重新计算并施加掩码。
   *
   * 绝不抛异常：agent/created 是串行事件，抛出会中断会话创建。
   *
   * @param {object} agent - 目标 agent。
   */
  function applyToAgent(agent) {
    try {
      const scoped = agent?.ctx
      if (scoped === undefined) {
        ctx.logger.warn('dsh-preset-tuning: agent 没有作用域上下文，跳过工具过滤')
        return
      }
      const tools = scoped.tools ?? ctx.tools
      if (tools === undefined) {
        ctx.logger.warn('dsh-preset-tuning: 找不到 tools 服务，跳过工具过滤')
        return
      }

      const entry = seen.get(agent) ?? {}

      // 先撤销上一次的掩码，否则改规则只会叠加而不会替换。
      if (entry.dispose !== undefined) {
        const dispose = entry.dispose
        entry.dispose = undefined
        try {
          dispose()
        } catch (error) {
          ctx.logger.warn(`dsh-preset-tuning: 撤销旧掩码失败：${String(error)}`)
        }
      }
      seen.set(agent, entry)

      const known = knownToolNames(tools, agent)
      if (known.length === 0) {
        ctx.logger.warn('dsh-preset-tuning: 读不到工具清单，跳过工具过滤（配置未生效）')
        return
      }
      lastKnownTools = known

      // 技能清单：异步取，取不到不影响工具过滤。
      //
      // 两个来源要合并：
      //   list({ scope })  本 preset 视角的**有效**清单——被影子遮蔽的项会读成
      //                    我们注册的影子（source: runtime、没有 path），
      //                    所以不能用它来判断归属。
      //   list({})         全局层，影子不在这一层，读到的是真身。
      // 用真身的 provider/source/path 归档，用有效清单的 invocation 反映可见性。
      try {
        const skills = ctx.get('skills')
        if (skills !== undefined && typeof skills.list === 'function') {
          Promise.all([skills.list({ scope: agent }), skills.list({})])
            .then(([effective, global]) => {
              const originals = new Map(global.map((entry) => [entry.name, entry]))
              lastKnownSkills = effective.map((entry) => {
                // 影子（runtime 来源且全局有同名真身）用真身的信息
                const real = entry.source === 'runtime' ? originals.get(entry.name) ?? entry : entry
                return {
                  name: entry.name,
                  description: real.description,
                  provider: real.provider ?? 'unknown',
                  source: real.source ?? 'unknown',
                  packageName: packageFromPath(real.path),
                  modelInvocable: entry.invocation?.modelInvocable ?? true,
                }
              })
            })
            .catch(() => {
              // 读取失败保持上一次的清单。
            })
        }
      } catch {
        // 服务不可用就算了，技能清单只是管理用途。
      }

      /** @type {Set<string>} */
      const deny = new Set()
      /** @type {Set<string>} */
      const keep = new Set()

      matchers.deny.forEach((regExp, index) => {
        let hit = 0
        for (const toolName of known) {
          if (regExp.test(toolName)) {
            deny.add(toolName)
            hit += 1
          }
        }
        if (hit === 0) {
          ctx.logger.warn(
            `dsh-preset-tuning: tools.deny[${index}] "${rules.deny[index]}" 没有匹配到任何工具`,
          )
        }
      })

      matchers.allow.forEach((regExp, index) => {
        let hit = 0
        for (const toolName of known) {
          if (regExp.test(toolName)) {
            keep.add(toolName)
            hit += 1
          }
        }
        if (hit === 0) {
          ctx.logger.warn(
            `dsh-preset-tuning: tools.allow[${index}] "${rules.allow[index]}" 没有匹配到任何工具`,
          )
        }
      })

      /**
       * 只在命中的名字里调用 restrict。
       *
       * allow 语义是「只保留这些」——如果配了 allow 却一条都没匹配上，直接调用
       * 会让会话失去全部工具。这种情况必须跳过并报警，不能照做。
       */
      const filter = {}
      // except 例外：从 deny 集合里摘掉。
      if (rules.except.length > 0) {
        for (const regExp of matchers.except) {
          for (const toolName of [...deny]) if (regExp.test(toolName)) deny.delete(toolName)
        }
      }

      // 来源级三态：整组压掉 / 整组放出，作用在 except 之后、组装 filter 之前。
      // 它不读也不改 deny/allow/except，所以切回常规时逐个工具的记忆原样还在。
      const sourceStates = rules.sources ?? {}
      if (Object.keys(sourceStates).length > 0) {
        try {
          const owners = loadOwners()
          const exact = buildExact(owners)
          for (const toolName of known) {
            const state = sourceStates[classify(toolName, owners, exact).id]
            if (state === 'off') {
              deny.add(toolName)
            } else if (state === 'on') {
              deny.delete(toolName)
              // 配了 allow 时，'on' 也要把名字放进保留集，否则仍会被 allow 漏掉。
              if (matchers.allow.length > 0) keep.add(toolName)
            }
          }
        } catch (error) {
          // 归属表读不到就只按逐个工具算，不能让整组开关把会话搞挂。
          ctx.logger.warn(`dsh-preset-tuning: 来源级开关应用失败，已忽略：${String(error)}`)
        }
      }

      if (deny.size > 0) filter.deny = [...deny]
      if (matchers.allow.length > 0) {
        if (keep.size === 0) {
          ctx.logger.warn(
            'dsh-preset-tuning: 配置了 tools.allow 但没有匹配到任何工具，已跳过 allow 掩码（否则会清空全部工具）',
          )
        } else {
          filter.allow = [...keep]
        }
      }

      // 记下「算完规则之后，这个名字到底看不看得见」。
      //
      // 两条隐藏途径都要算进来：被 deny 命中的，以及配了 allow 却没被选中的。
      // 这一步故意放在 except / sources / allow 全部处理完之后——中间任何一步
      // 都可能把某个名字放回来，早了就会少报。
      const allowConfigured = filter.allow !== undefined
      const hiddenNow = []
      for (const toolName of known) {
        if (deny.has(toolName)) hiddenNow.push(toolName)
        else if (allowConfigured && !keep.has(toolName)) hiddenNow.push(toolName)
      }
      entry.hidden = hiddenNow
      entry.known = known
      lastHidden = hiddenNow
      lastHiddenSet = new Set(hiddenNow)
      lastEnabled = known.filter((toolName) => !lastHiddenSet.has(toolName))

      if (filter.deny === undefined && filter.allow === undefined) {
        ctx.logger.debug?.('dsh-preset-tuning: 本会话没有需要改动的工具')
        return
      }

      const summary =
        `隐藏 ${filter.deny?.length ?? 0} 个工具` +
        `${filter.allow === undefined ? '' : `，只保留 ${filter.allow.length} 个`}`

      if (rules.dryRun) {
        ctx.logger.info(`dsh-preset-tuning: [dryRun] 将${summary}（agent ${agent.id ?? '?'}）`)
        return
      }

      entry.dispose = scoped.tools.restrict(filter)
      ctx.logger.info(`dsh-preset-tuning: 已${summary}（agent ${agent.id ?? '?'}）`)
    } catch (error) {
      // 降级而非中断：一次过滤失败不该让会话建不出来。
      ctx.logger.warn(`dsh-preset-tuning: 工具过滤失败，已跳过：${String(error)}`)
    }
  }

  /** 把所有已见 agent 的掩码按当前规则重算一遍。 */
  function applyAll() {
    for (const agent of [...seen.keys()]) applyToAgent(agent)
  }

  ctx.on('agent/created', ({ agent }) => {
    lastAgent = agent
    seen.set(agent, seen.get(agent) ?? {})
    applyToAgent(agent)
  })

  // 会话结束就忘掉它，别让 Map 长期持有已销毁的 agent。
  ctx.on('agent/disposed', ({ agent }) => {
    seen.delete(agent)
    if (lastAgent === agent) lastAgent = null
  })

  /**
   * 现采一份清单：每次调用都重新读工具与技能，所以界面刷新能看到最新状态，
   * 而不是会话创建那一刻的快照。
   *
   * 技能要合并两层：`list({ scope })` 是本 preset 的有效清单（被影子遮蔽的项读成影子），
   * `list({})` 是全局层（读到的才是真身）。归属取真身，可见性取有效清单。
   *
   * @returns {Promise<{tools: string[], skills: object[]}>} 清单。
   */
  async function collectInventory() {
    const agent = lastAgent
    if (agent === null) return { tools: lastKnownTools, skills: lastKnownSkills, enabled: lastEnabled }

    try {
      const scoped = agent.ctx
      const tools = scoped?.tools ?? ctx.tools
      if (tools !== undefined) {
        const known = knownToolNames(tools, agent)
        if (known.length > 0) lastKnownTools = known
      }
    } catch {
      // 保持上一次的工具清单。
    }

    try {
      const skills = ctx.get('skills')
      if (skills !== undefined && typeof skills.list === 'function') {
        const [effective, global] = await Promise.all([skills.list({ scope: agent }), skills.list({})])
        const originals = new Map(global.map((entry) => [entry.name, entry]))
        lastKnownSkills = effective.map((entry) => {
          const real = entry.source === 'runtime' ? originals.get(entry.name) ?? entry : entry
          return {
            name: entry.name,
            description: real.description,
            provider: real.provider ?? 'unknown',
            source: real.source ?? 'unknown',
            packageName: packageFromPath(real.path),
            modelInvocable: entry.invocation?.modelInvocable ?? true,
          }
        })
      }
    } catch {
      // 保持上一次的技能清单。
    }

    return { tools: lastKnownTools, skills: lastKnownSkills, enabled: lastEnabled }
  }

  // ── 订阅 Host 服务的规则 ──────────────────────────────────────────────────
  // 没配 key、或没挂 tuning-registry 时，就只用内联规则——不会报错、不会阻塞。
  if (config.key !== undefined) {
    ctx.inject(['tuningRegistry'], (child) => {
      const service = child.tuningRegistry
      // 让 tools_set 能拿到写入通道。赋值必须在 register 之前——工具在 apply
      // 期间就注册好了，但真正执行要等到某一步调用，那时这里已经跑过。
      registryService = service
      const undo = service.register(config.key, (next) => {
        try {
          // 服务里的规则形状与内联一致；没配该 key 时回退到内联默认值。
          const nextTools = next?.tools === undefined
            ? config.tools
            : normalizeTools(next.tools, `preset-tuning.json["${config.key}"].tools`)
          rules = nextTools
          matchers = compileRules(rules)
          applyAll()
          if (next?.skills !== undefined) {
            skillDeny = asStringArray(next.skills.deny, `preset-tuning.json["${config.key}"].skills.deny`)
            applySkillShadows()
          }
        } catch (error) {
          ctx.logger.warn(`dsh-preset-tuning: 应用外部规则失败，已保留原规则：${String(error)}`)
        }
      })
      child.effect(() => () => undo(), 'dsh-preset-tuning.registry')
      ctx.logger.info(`dsh-preset-tuning: 已订阅 tuningRegistry 的 "${config.key}"`)

      // 上报工具清单，供 Host 服务按归属整理、并与基线对比出 [新增] / [失效]。
      // 回调是惰性的：只有服务来问时才读，且返回的是遮蔽前的全集。
      const dropInventory = service.declareInventory(config.key, collectInventory)
      child.effect(() => () => dropInventory(), 'dsh-preset-tuning.inventory')
    })
  }

  ctx.logger.info(
    `dsh-preset-tuning: 已挂载（内联 deny ${config.tools.deny.length} 条、` +
      `allow ${config.tools.allow.length} 条、提示词段落 ${config.prompts.sections.length} 段` +
      `${config.key === undefined ? '' : `、规则键 "${config.key}"`}` +
      `${config.tools.dryRun ? '，试运行模式' : ''}）`,
  )
}

// 不导出 Config：见文件头注释。
export { apply, inject, name }
