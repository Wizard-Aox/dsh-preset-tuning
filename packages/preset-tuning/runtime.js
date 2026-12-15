/**
 * dsh-preset-tuning —— Host 平面的运行期（按 agent 的 preset id 生效）
 *
 * 为什么不再依赖 preset 里的插件行：
 *
 *   旧设计把「施加掩码」写成一个 preset 级插件（preset.js），只有把它挂进某个
 *   preset 的 plugins 列表，那个 preset 才受管。DSH 内置的 preset（standard /
 *   chat / ptc / minimal / cordis）由 dsh-web-app 声明，用户改不了它们的列表，
 *   于是工具管理永远碰不到系统 preset。
 *
 *   现在改由 profile 平面的 Host 插件统一接管：
 *     - 监听所有 `agent/created`（Host 在作用域链顶端，能收到所有 agent 的事件）
 *     - 用 `agentPresets.composedPreset(agent.ctx)` 读出该 agent 的 preset id
 *     - 规则键就是 preset id，规则来自 tuningRegistry（$DSH_HOME/preset-tuning/rules.json）
 *     - 在 agent.ctx 自己的作用域里施加工具限制、技能影子、可用性说明
 *
 *   这样任何 preset（内置的、用户新建的、未来才出现的）都自动可管，不需要
 *   在 preset 里加任何一行，也不用抄官方 preset 的定义。
 *
 * ── 与 DSH 内部接口的对接点（0.3.0 核对过） ──────────────────────────────────
 *
 *   工具过滤    agent.ctx.get('tools').restrict(filter)   —— 在 agent 作用域生效
 *   收集清单    tools.names(agent).known                  —— 遮蔽前全集
 *   技能影子    agent.ctx.get('skills').register(...)      —— 注册进 agent 自己那层作用域
 *   说明段落    systemPrompt.section({ text })              —— 注册在 profile 平面（全局层），
 *                                                             text 回调按当前 agent 现算
 *   规则变化    tuningRegistry.watch(cb)                    —— 任何 key 的规则变化都会通知
 *   无活跃会话   agentPresets.acquireScope(presetId)        —— 借一个 preset 代际的作用域读清单
 *
 * 注意：agent/created 是串行事件，监听器抛异常会中断会话创建。这里所有入口都
 * 包了 try/catch，失败只记日志、绝不上抛。
 */

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

import { UNCLASSIFIED, buildExact, classify, loadOwners } from './owners.js'
import {
  DEFAULT_SECTION_ORDER,
  NOTICE_SECTION,
  compileRules,
  computeToolPlan,
  knownToolNames,
  normalizeSkills,
  normalizeTools,
  packageFromPath,
  skillPlan,
} from './rules.js'

/**
 * 从 DSH 安装位置解析 `@deepseek-ai/dsh-tools`，取出 `defineTool`。
 *
 * 为什么不能直接 import：本插件装在 profile 的 node_modules 里，而
 * `@deepseek-ai/dsh-tools` 只存在于 dsh 自己的嵌套依赖中，profile 那一层看不到。
 * 用 dsh 的入口文件（`process.argv[1]`）作解析基准才找得到。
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

/**
 * 计算工具掩码的稳定指纹。用于工具变化重算时判断掩码有没有变；
 * 相同就跳过，避免无意义地撤销/重装以及 tools/change 自触发。
 * @param {{deny?: string[], allow?: string[]}} filter - 掩码。
 * @returns {string} 指纹。
 */
function maskSignatureOf(filter) {
  const sortOrNull = (list) => (list === undefined ? null : [...list].sort())
  return JSON.stringify({ deny: sortOrNull(filter.deny), allow: sortOrNull(filter.allow) })
}

/**
 * 把技能清单转成界面用的形状。
 *
 * 两个来源要合并：
 *   list({ scope })  当前视角的**有效**清单——被影子遮蔽的项会读成我们注册的影子
 *                    （source: runtime、没有 path），所以不能用它判断归属。
 *   list({})         全局层，影子不在这一层，读到的是真身。
 * 用真身的 provider/source/path 归档，用有效清单的 invocation 反映可见性。
 *
 * @param {object[]} effective - 有效清单。
 * @param {object[]} global - 全局层清单。
 * @returns {object[]} 界面用的技能描述。
 */
function describeSkills(effective, global) {
  const originals = new Map(global.map((entry) => [entry.name, entry]))
  return effective.map((entry) => {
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

/**
 * 安装 Host 运行期。
 *
 * @param {object} input - 输入。
 * @param {object} input.ctx - profile 平面插件的 Host 上下文。
 * @param {object} input.service - tuningRegistry 服务对象。
 * @returns {{ collectInventory: (key: string) => Promise<object | undefined> }} 运行期接口。
 */
export function installTuningRuntime({ ctx, service }) {
  /**
   * 跟踪到的 agent。
   * @type {Map<object, { key: string, known: string[], hidden: string[], enabled: string[], skillGroups: object[], skillOriginals: Map<string, object>, disposeMask?: () => void, maskSignature?: string, disposeSkills: Array<() => void> }>}
   */
  const agents = new Map()
  /** @type {Map<string, Set<object>>} preset id → 该 preset 的活跃 agent */
  const byKey = new Map()

  /** 合并 tools/change 的防抖定时器；undefined 表示当前没有待处理的刷新。 */
  let toolRefreshTimer
  /** 调用 tools.restrict() / 撤销掩码时的嵌套计数：>0 时忽略自己发出的 tools/change。 */
  let toolEffectDepth = 0
  /** 合并 skills/change 的防抖定时器。 */
  let skillRefreshTimer
  /** 调用 skills.register() / 撤销影子时的嵌套计数：>0 时忽略自己发出的 skills/change。 */
  let skillEffectDepth = 0

  /** @param {string} message - 告警内容。 */
  const warn = (message) => ctx.logger.warn(`dsh-preset-tuning: ${message}`)

  /**
   * 在调用 tools.restrict() / 撤销掩码期间屏蔽自己发出的 tools/change。
   * 否则监听器会把插件自己的变更当成外部工具变化，反复触发重算。
   * @template T
   * @param {() => T} fn - 同步调用。
   * @returns {T} 返回值。
   */
  function withToolEffect(fn) {
    toolEffectDepth += 1
    try {
      return fn()
    } finally {
      toolEffectDepth -= 1
    }
  }

  /**
   * 在注册/撤销技能影子期间屏蔽自己发出的 skills/change。
   * 否则监听器会把插件自己的影子变更当成外部技能目录变化，反复刷新。
   * @template T
   * @param {() => T} fn - 同步调用。
   * @returns {T} 返回值。
   */
  function withSkillEffect(fn) {
    skillEffectDepth += 1
    try {
      return fn()
    } finally {
      skillEffectDepth -= 1
    }
  }

  /**
   * 构造与 dsh-tool-skill 一致的技能查询选项。
   *
   * 必须带上 agent 的工作目录：不带 cwd 时，工作区级技能（比如本工作区的
   * `.dsh/skills/memory`）不会出现在 skills.list() 的清单里。
   *
   * @param {object | undefined} scope - 活跃 agent（带 session）或预设代际作用域键。
   * @returns {Promise<object>} skills.list() 的查询选项。
   */
  async function skillLookupFor(scope) {
    const base = { scope }
    if (scope === undefined || scope.session === undefined) return base
    const working = ctx.get('workingDirectory')
    if (working === undefined) return base
    try {
      const host = typeof working.host === 'function' ? working.host(scope.session) : undefined
      if (host !== undefined && typeof host.cwd === 'string') {
        return { ...base, cwd: host.cwd, host: host.id }
      }
      if (typeof working.ensure === 'function') {
        const cwd = await working.ensure(scope)
        if (typeof cwd === 'string' && cwd.length > 0) return { ...base, cwd }
      }
    } catch {
      // 拿不到工作目录就退回只按 scope 查；全局/预设层仍可见，仅少了工作区技能。
    }
    return base
  }

  /**
   * 读出 agent 当前装配的 preset id。
   * @param {object} agent - 目标 agent。
   * @returns {string | undefined} preset id。
   */
  function presetIdOf(agent) {
    try {
      const presets = ctx.get('agentPresets')
      if (presets !== undefined) {
        if (typeof presets.composedPreset === 'function') {
          const id = presets.composedPreset(agent.ctx)
          if (typeof id === 'string' && id.length > 0) return id
        }
        if (typeof presets.presetForSession === 'function') {
          const id = presets.presetForSession(agent.session)
          if (typeof id === 'string' && id.length > 0) return id
        }
      }
    } catch {
      // 服务缺席或内部异常时退回 session header。
    }
    const fromHeader = agent?.session?.header?.agentPreset
    return typeof fromHeader === 'string' && fromHeader.length > 0 ? fromHeader : undefined
  }

  /**
   * 读取并归一化某个 preset id 的规则。
   * @param {string} key - preset id。
   * @returns {{tools: object, skills: {deny: string[], sources: Record<string, 'on'|'off'>}}} 归一化后的规则。
   */
  function rulesFor(key) {
    let raw
    try {
      raw = service.getRules(key)
    } catch (error) {
      warn(`读取规则 "${key}" 失败，已按空规则处理：${String(error)}`)
      raw = undefined
    }
    try {
      return {
        tools: normalizeTools(raw?.tools, `rules["${key}"].tools`),
        skills: normalizeSkills(raw?.skills, `rules["${key}"].skills`),
      }
    } catch (error) {
      warn(`规则 "${key}" 无效，已按空规则处理：${String(error)}`)
      return {
        tools: normalizeTools(undefined, 'rules.tools'),
        skills: normalizeSkills(undefined, 'rules.skills'),
      }
    }
  }

  /**
   * 读归属表；读不到时返回 undefined（来源级开关会被跳过）。
   * @returns {{owners: object, exact: Map<string, object>} | undefined}
   */
  function ownerIndex() {
    try {
      const owners = loadOwners()
      return { owners, exact: buildExact(owners) }
    } catch {
      return undefined
    }
  }

  /**
   * 算出一个 preset 在一组已知工具名上的掩码与隐藏集合。
   * @param {string} key - preset id。
   * @param {string[]} known - 遮蔽前工具全集。
   * @returns {{rules: object, filter: object, hidden: string[]}} 计划。
   */
  function planFor(key, known) {
    const rules = rulesFor(key)
    const matchers = compileRules(rules.tools)
    const { filter, hidden } = computeToolPlan({
      rules: rules.tools,
      matchers,
      known,
      ownerIndex: ownerIndex(),
      warn,
    })
    return { rules, filter, hidden }
  }

  /**
   * 撤销一个 agent 身上的旧工具掩码。
   * @param {object} entry - agent 条目。
   */
  function disposeMask(entry) {
    if (entry.disposeMask === undefined) return
    const dispose = entry.disposeMask
    entry.disposeMask = undefined
    try {
      withToolEffect(dispose)
    } catch (error) {
      warn(`撤销旧掩码失败：${String(error)}`)
    }
  }

  /**
   * 撤销一个 agent 身上的旧技能影子。
   * @param {object} entry - agent 条目。
   */
  function disposeSkillShadows(entry) {
    const disposers = entry.disposeSkills
    entry.disposeSkills = []
    for (const dispose of disposers) {
      try {
        withSkillEffect(dispose)
      } catch {
        // 已失效的撤销函数忽略。
      }
    }
  }

  /**
   * 撤销一个 agent 身上的全部旧效果（工具掩码 + 技能影子）。
   * @param {object} entry - agent 条目。
   */
  function disposeEntryEffects(entry) {
    disposeMask(entry)
    disposeSkillShadows(entry)
  }

  /**
   * 把一个 agent 从按 key 索引的集合里移除。
   * @param {string} key - preset id。
   * @param {object} agent - agent。
   */
  function removeFromKey(key, agent) {
    const set = byKey.get(key)
    if (set === undefined) return
    set.delete(agent)
    if (set.size === 0) byKey.delete(key)
  }

  /**
   * 把 agent 加入按 key 索引的集合。
   * @param {string} key - preset id。
   * @param {object} agent - agent。
   */
  function addToKey(key, agent) {
    let set = byKey.get(key)
    if (set === undefined) {
      set = new Set()
      byKey.set(key, set)
    }
    set.add(agent)
  }

  /**
   * 异步刷新一个 agent 的技能影子。
   *
   * 工具规则只需要名字就能匹配；技能组级开关则要先读技能清单，才知道组里有
   * 哪些技能——所以这一步是异步的，并用 skillGeneration 丢弃过期结果。
   *
   * @param {object} agent - 目标 agent。
   * @param {object} entry - agent 条目。
   * @param {string} key - preset id。
   * @param {object} rules - 归一化后的规则。
   * @param {number} generation - 本次刷新的代号。
   */
  async function applySkillShadows(agent, entry, key, rules, generation) {
    let skills
    try {
      skills = agent.ctx.get?.('skills')
    } catch {
      skills = undefined
    }
    if (skills === undefined || typeof skills.list !== 'function' || typeof skills.register !== 'function') {
      if (rules.skills.deny.length > 0 || Object.keys(rules.skills.sources ?? {}).length > 0) {
        warn('找不到 skills 服务，技能隐藏规则未生效')
      }
      entry.skillGroups = []
      return
    }
    let effective
    let global
    const lookup = await skillLookupFor(agent)
    try {
      ;[effective, global] = await Promise.all([skills.list(lookup), skills.list({})])
    } catch (error) {
      warn(`读取技能清单失败，技能隐藏规则未更新：${String(error)}`)
      return
    }
    // 异步等待期间规则可能又变了，或 agent 已销毁——丢弃过期结果。
    if (agents.get(agent) !== entry || entry.skillGeneration !== generation) return

    // 记住真身元数据：被影子遮住的技能（尤其是预设/工作区作用域提供的）在
    // 全局清单里可能查不到，下次重算要靠这份缓存还原它的分组。
    const originalCache = entry.skillOriginals ?? new Map()
    for (const item of effective) {
      if (item.source !== 'runtime') originalCache.set(item.name, item)
    }
    entry.skillOriginals = originalCache
    const originals = new Map(global.map((item) => [item.name, item]))
    for (const [name, item] of originalCache) originals.set(name, item)

    const plan = skillPlan(effective, [...originals.values()], rules.skills)
    entry.skillGroups = plan.groups
    // 先撤掉旧影子再注册新影子：同一作用域下同名 runtime 技能先到先得，
    // 旧的还在时新注册会被忽略并打警告。
    withSkillEffect(() => {
      disposeSkillShadows(entry)
      for (const skillName of plan.hidden) {
        try {
          entry.disposeSkills.push(
            skills.register({
              name: skillName,
              description: '（本 preset 中已隐藏）',
              content: `该技能在 preset "${key}" 中被隐藏。`,
              source: 'runtime',
              invocation: { modelInvocable: false, userInvocable: false },
            }),
          )
        } catch (error) {
          warn(`注册技能影子 "${skillName}" 失败：${String(error)}`)
        }
      }
    })
  }

  /**
   * 同步部分：工具过滤掩码。
   * @param {object} agent - 目标 agent。
   * @param {object} scoped - agent 的作用域上下文。
   * @param {object} entry - agent 条目。
   * @param {string} key - preset id。
   * @param {object} rules - 归一化后的规则。
   */
  function applyToolMask(agent, scoped, entry, key, rules) {
    let tools
    try {
      tools = scoped.get?.('tools')
    } catch {
      tools = undefined
    }
    if (tools === undefined) {
      warn('找不到 tools 服务，跳过工具过滤')
      return
    }
    /** 清掉旧掩码并复位指纹。 */
    const clearMask = () => {
      disposeMask(entry)
      entry.maskSignature = undefined
    }
    const known = knownToolNames(tools, agent)
    if (known.length === 0) {
      entry.known = []
      entry.hidden = []
      entry.enabled = []
      clearMask()
      const hasRules =
        rules.tools.deny.length > 0 ||
        rules.tools.allow.length > 0 ||
        rules.tools.except.length > 0 ||
        Object.keys(rules.tools.sources ?? {}).length > 0
      if (hasRules) warn('读不到工具清单，跳过工具过滤（配置未生效）')
      return
    }

    const plan = planFor(key, known)
    entry.known = known
    entry.hidden = plan.hidden
    const hiddenSet = new Set(plan.hidden)
    entry.enabled = known.filter((toolName) => !hiddenSet.has(toolName))

    const hasFilter = plan.filter.deny !== undefined || plan.filter.allow !== undefined

    const summary =
      `隐藏 ${plan.filter.deny?.length ?? 0} 个工具` +
      `${plan.filter.allow === undefined ? '' : `，只保留 ${plan.filter.allow.length} 个`}`

    if (plan.rules.tools.dryRun) {
      clearMask()
      ctx.logger.info(`dsh-preset-tuning: [dryRun] 将${summary}（preset "${key}"，agent ${agent.id ?? '?'}）`)
      return
    }

    if (!hasFilter) {
      clearMask()
      ctx.logger.debug?.(`dsh-preset-tuning: preset "${key}" 没有需要改动的工具`)
      return
    }

    const signature = maskSignatureOf(plan.filter)
    if (entry.disposeMask !== undefined && entry.maskSignature === signature) return

    // 先撤旧掩码再装新的；这期间 tools/change 由 withToolEffect 屏蔽。
    clearMask()
    entry.disposeMask = withToolEffect(() => tools.restrict(plan.filter))
    entry.maskSignature = signature
    ctx.logger.info(`dsh-preset-tuning: 已${summary}（preset "${key}"，agent ${agent.id ?? '?'}）`)
  }

  /**
   * 为一个 agent 重新计算并施加全部调优效果。
   *
   * 工具掩码同步施加；技能影子需要先读技能清单，所以异步完成后才 resolve。
   * agent/created 的监听器会返回这个 Promise，让会话创建等到影子就位。
   *
   * @param {object} agent - 目标 agent。
   * @returns {Promise<void>}
   */
  async function applyAgent(agent) {
    try {
      const scoped = agent?.ctx
      if (scoped === undefined) {
        warn('agent 没有作用域上下文，跳过调优')
        return
      }
      const key = presetIdOf(agent)
      const previous = agents.get(agent)
      if (key === undefined) {
        if (previous !== undefined) {
          disposeEntryEffects(previous)
          removeFromKey(previous.key, agent)
          agents.delete(agent)
        }
        return
      }

      let entry = previous
      if (entry === undefined) {
        entry = {
          key,
          known: [],
          hidden: [],
          enabled: [],
          skillGroups: [],
          skillOriginals: new Map(),
          disposeMask: undefined,
          maskSignature: undefined,
          disposeSkills: [],
          skillGeneration: 0,
        }
        agents.set(agent, entry)
      } else if (entry.key !== key) {
        disposeEntryEffects(entry)
        removeFromKey(entry.key, agent)
        entry.key = key
        entry.known = []
        entry.hidden = []
        entry.enabled = []
        entry.skillGroups = []
        entry.skillOriginals = new Map()
        entry.maskSignature = undefined
      }
      // 同 key 重算时不预先撤销掩码：交给 applyToolMask 对比指纹，没变就跳过。
      addToKey(key, agent)

      const rules = rulesFor(key)
      entry.skillGeneration += 1
      const generation = entry.skillGeneration

      applyToolMask(agent, scoped, entry, key, rules)
      await applySkillShadows(agent, entry, key, rules, generation)
    } catch (error) {
      warn(`应用规则失败，已跳过：${String(error)}`)
    }
  }

  /**
   * 忘掉一个已销毁的 agent。
   * @param {object} agent - agent。
   */
  function forgetAgent(agent) {
    if (agent === undefined || agent === null) return
    const entry = agents.get(agent)
    if (entry === undefined) return
    disposeEntryEffects(entry)
    removeFromKey(entry.key, agent)
    agents.delete(agent)
  }

  /**
   * 按 preset id 重算它名下所有活跃 agent。
   * @param {string} key - preset id。
   */
  function applyKey(key) {
    const set = byKey.get(key)
    if (set === undefined) return
    for (const agent of [...set]) applyAgent(agent)
  }

  /**
   * 工具变化时只重算工具掩码（不重刷技能影子）。
   *
   * 如果发现 agent 的 preset 已经变了，退回完整的 applyAgent。
   *
   * @param {object} agent - 目标 agent。
   */
  function refreshToolMask(agent) {
    try {
      const entry = agents.get(agent)
      if (entry === undefined) return
      const scoped = agent?.ctx
      if (scoped === undefined) return
      const key = presetIdOf(agent)
      if (key === undefined || key !== entry.key) {
        void applyAgent(agent)
        return
      }
      applyToolMask(agent, scoped, entry, key, rulesFor(key))
    } catch (error) {
      warn(`工具变化后刷新掩码失败：${String(error)}`)
    }
  }

  /**
   * 合并同一轮里连续的工具变更（一次 MCP 工具同步会连续注册多个工具）。
   */
  function scheduleToolRefresh() {
    if (toolRefreshTimer !== undefined) return
    toolRefreshTimer = setTimeout(() => {
      toolRefreshTimer = undefined
      for (const agent of [...agents.keys()]) refreshToolMask(agent)
    }, 50)
  }

  /**
   * 技能目录变化时只重刷技能影子与技能组快照（不碰工具掩码）。
   * @param {object} agent - 目标 agent。
   */
  function refreshSkills(agent) {
    try {
      const entry = agents.get(agent)
      if (entry === undefined) return
      if (agent?.ctx === undefined) return
      const key = presetIdOf(agent)
      if (key === undefined || key !== entry.key) {
        void applyAgent(agent)
        return
      }
      entry.skillGeneration += 1
      const generation = entry.skillGeneration
      void applySkillShadows(agent, entry, key, rulesFor(key), generation).catch((error) => {
        warn(`技能变化后刷新失败：${String(error)}`)
      })
    } catch (error) {
      warn(`技能变化后刷新失败：${String(error)}`)
    }
  }

  /** 合并同一轮里连续的技能变更（目录刷新、技能包加载等）。 */
  function scheduleSkillRefresh() {
    if (skillRefreshTimer !== undefined) return
    skillRefreshTimer = setTimeout(() => {
      skillRefreshTimer = undefined
      for (const agent of [...agents.keys()]) refreshSkills(agent)
    }, 50)
  }

  /**
   * 生成「工具与技能可用性」文本（按 agent 现算）。
   *
   * 设计：这里常驻的是**组级**启用概览（覆盖所有工具组与技能组），
   * 具体到单个工具/技能的明细由模型按需调 tools_list 拉取。
   *
   * @param {object} agent - 求值时的 agent。
   * @returns {string} 说明文本；没有可列出的组时为空串。
   */
  function noticeText(agent) {
    const entry = agent === undefined || agent === null ? undefined : agents.get(agent)
    if (entry === undefined) return ''
    const known = entry?.known ?? []
    const hidden = entry?.hidden ?? []
    const hiddenSet = new Set(hidden)
    const skillGroups = entry.skillGroups ?? []
    if (known.length === 0 && skillGroups.length === 0) return ''

    let owners
    let exact
    try {
      owners = loadOwners()
      exact = buildExact(owners)
    } catch {
      owners = { groups: [], generated: {} }
      exact = new Map()
    }

    const toolSources = rulesFor(entry.key).tools.sources ?? {}
    const toolModeOf = (id) => {
      const state = toolSources[id]
      return state === 'on' ? 'all' : state === 'off' ? 'none' : 'inherit'
    }

    // 工具组：按 group id 聚合，覆盖所有已知工具组（不只是被隐藏的）
    const perSource = new Map()
    for (const toolName of known) {
      const group = classify(toolName, owners, exact)
      let bucket = perSource.get(group.id)
      if (bucket === undefined) {
        bucket = {
          id: group.id,
          label: String(group.label ?? group.id),
          mode: toolModeOf(group.id),
          total: 0,
          hidden: 0,
        }
        perSource.set(group.id, bucket)
      }
      bucket.total += 1
      if (hiddenSet.has(toolName)) bucket.hidden += 1
    }
    const toolBuckets = [...perSource.values()].sort((left, right) => left.id.localeCompare(right.id))

    const lines = ['# 工具与技能可用性', '']
    if (toolBuckets.length > 0) {
      const total = known.length
      const available = total - hidden.length
      lines.push(`工具（可用 ${available}/${total}）`)
      for (const bucket of toolBuckets) {
        const display = bucket.id === UNCLASSIFIED.id ? bucket.label : bucket.id
        lines.push(`- ${display}（${bucket.mode}）：${bucket.total - bucket.hidden}/${bucket.total}`)
      }
    }
    if (skillGroups.length > 0) {
      let skillTotal = 0
      let skillEnabled = 0
      for (const group of skillGroups) {
        skillTotal += group.items.length
        skillEnabled += group.enabled
      }
      if (toolBuckets.length > 0) lines.push('')
      lines.push(`技能（可用 ${skillEnabled}/${skillTotal}）`)
      for (const group of [...skillGroups].sort((left, right) => left.id.localeCompare(right.id))) {
        lines.push(`- ${group.id}（${group.mode}）：${group.enabled}/${group.items.length}`)
      }
    }

    const manageGone = hiddenSet.has('tools_set') || hiddenSet.has('tools_list')
    lines.push(
      '',
      manageGone
        ? '（管理工具已关闭，需要术在「能力调优」页恢复）'
        : '用 tools_list 查看明细，用 tools_set 切换单个条目或整组。',
    )

    return lines.join('\n')
  }

  /**
   * 从一个作用域（agent 作用域键或 preset 代际的 scope key）读取清单。
   * @param {string} key - preset id。
   * @param {object} scope - 作用域键。
   * @returns {Promise<{tools: string[], skills: object[], enabled: string[]} | undefined>}
   */
  async function collectFromScope(key, scope) {
    const toolsService = ctx.get('tools')
    if (toolsService === undefined) return undefined
    const known = knownToolNames(toolsService, scope)
    const { hidden } = planFor(key, known)
    const hiddenSet = new Set(hidden)
    const enabled = known.filter((name) => !hiddenSet.has(name))

    let skills = []
    try {
      const skillsService = ctx.get('skills')
      if (skillsService !== undefined && typeof skillsService.list === 'function') {
        const lookup = await skillLookupFor(scope)
        const [effective, globalRaw] = await Promise.all([
          skillsService.list(lookup),
          skillsService.list({}),
        ])
        // 合并缓存里的真身元数据，让被影子的预设/工作区技能仍能按原分组展示。
        let global = globalRaw
        const cached = agents.get(scope)?.skillOriginals
        if (cached !== undefined && cached.size > 0) {
          const merged = new Map(globalRaw.map((item) => [item.name, item]))
          for (const [name, item] of cached) merged.set(name, item)
          global = [...merged.values()]
        }
        skills = describeSkills(effective, global)
      }
    } catch {
      // 技能清单读不到不影响工具清单。
    }

    return { tools: known, skills, enabled }
  }

  /**
   * 取某个 preset 的清单。
   *
   * 优先用该 preset 的活跃会话（能看到按需加载等 per-agent 工具）；
   * 没有活跃会话时，向 agentPresets 借一代作用域来读（系统 preset 也能看）。
   *
   * @param {string} key - preset id。
   * @returns {Promise<{tools: string[], skills: object[], enabled: string[]} | undefined>}
   */
  async function collectInventory(key) {
    const set = byKey.get(key)
    if (set !== undefined && set.size > 0) {
      let agent
      for (const candidate of set) agent = candidate
      if (agent !== undefined) {
        const raw = await collectFromScope(key, agent)
        if (raw !== undefined) return raw
      }
    }

    const presets = ctx.get('agentPresets')
    if (presets !== undefined && typeof presets.acquireScope === 'function') {
      let lease
      try {
        lease = await presets.acquireScope(key)
      } catch {
        lease = undefined
      }
      if (lease !== undefined && lease.key !== undefined) {
        try {
          return await collectFromScope(key, lease.key)
        } finally {
          try {
            if (typeof lease[Symbol.asyncDispose] === 'function') await lease[Symbol.asyncDispose]()
          } catch {
            // 释放租约失败不影响清单结果。
          }
        }
      }
    }
    return undefined
  }

  // ── 事件接线 ────────────────────────────────────────────────────────────────

  // 返回 Promise：agent/created 是 serial 事件，会话创建会等技能影子就位。
  ctx.on('agent/created', (payload) => applyAgent(payload?.agent))

  ctx.on('agent/disposed', (payload) => {
    forgetAgent(payload?.agent)
  })

  // 会话在首轮之前可以换 preset：换完重新算一遍，用新 preset 的规则。
  ctx.on('agent-preset/selected', (sessionId) => {
    try {
      const agentsService = ctx.get('agents')
      const agent = agentsService?.get?.(sessionId)
      if (agent !== undefined) applyAgent(agent)
    } catch (error) {
      warn(`preset 切换后重新应用失败：${String(error)}`)
    }
  })

  // 工具清单会在运行期变化：MCP 服务器异步连接、重连、插件热更新都会后补注册
  // 工具。只在 agent 创建时拍快照会漏掉这些晚到的工具，所以监听 tools/change
  // 重算掩码；自己的 restrict/撤销已由 withToolEffect 屏蔽。
  ctx.on('tools/change', () => {
    if (toolEffectDepth > 0) return
    scheduleToolRefresh()
  })
  ctx.effect(() => () => {
    if (toolRefreshTimer !== undefined) {
      clearTimeout(toolRefreshTimer)
      toolRefreshTimer = undefined
    }
  }, 'dsh-preset-tuning.tools-refresh')

  // 技能目录也会晚到或临时变化（工作区技能、技能包、provider invalidate）。
  // 影子和技能组快照要跟着刷新，否则常驻概览和 tools_list 会漏掉后来出现的技能；
  // 自己的影子注册/撤销已由 withSkillEffect 屏蔽。
  ctx.on('skills/change', () => {
    if (skillEffectDepth > 0) return
    scheduleSkillRefresh()
  })
  ctx.effect(() => () => {
    if (skillRefreshTimer !== undefined) {
      clearTimeout(skillRefreshTimer)
      skillRefreshTimer = undefined
    }
  }, 'dsh-preset-tuning.skills-refresh')

  // 规则变化（setRules / 文件重载 / 内联默认值注册）→ 重算受影响的 preset。
  if (typeof service.watch === 'function') {
    const stopWatch = service.watch((key) => {
      try {
        if (key === undefined) {
          for (const agent of [...agents.keys()]) applyAgent(agent)
        } else {
          applyKey(key)
        }
      } catch (error) {
        warn(`规则变化后重新应用失败：${String(error)}`)
      }
    })
    ctx.effect(() => () => stopWatch(), 'dsh-preset-tuning.rules-watch')
  }

  // ── 全局提示段落（工具可用性说明）─────────────────────────────────────────
  ctx.inject(['systemPrompt'], (child) => {
    child.effect(
      () =>
        child.systemPrompt.section({
          name: NOTICE_SECTION,
          order: DEFAULT_SECTION_ORDER,
          text: (context) => noticeText(context?.agent),
          interpolate: false,
        }),
      'dsh-preset-tuning.notice()',
    )
  })

  // ── 管理工具 tools_list / tools_set（profile 平面 = 全局工具）───────────────
  loadDefineTool()
    .then((defineTool) => {
      if (defineTool === undefined) {
        warn('解析不到 @deepseek-ai/dsh-tools，tools_list / tools_set 未注册')
        return
      }
      ctx.inject(['tools'], (child) => {
        try {
          registerManagementTools(child, defineTool)
        } catch (error) {
          warn(`注册管理工具失败：${String(error)}`)
        }
      })
    })
    .catch((error) => warn(`加载 defineTool 失败：${String(error)}`))

  /**
   * 注册 tools_list / tools_set。
   * @param {object} child - 已注入 tools 服务的子上下文。
   * @param {Function} defineTool - dsh-tools 的 defineTool。
   */
  function registerManagementTools(child, defineTool) {
    /** 取当前 agent 的跟踪条目。 */
    const entryFor = (agent) => (agent === undefined || agent === null ? undefined : agents.get(agent))

    /** 当前 agent 的已知工具与隐藏集合。 */
    const viewFor = (agent) => {
      const entry = entryFor(agent)
      return {
        entry,
        key: entry?.key,
        known: entry?.known ?? [],
        hidden: new Set(entry?.hidden ?? []),
      }
    }

    /** 归属表；读不到就返回 undefined，调用方按「未归类」处理。 */
    const ownerIndexNow = () => ownerIndex()

    /** 规则里的来源三态（on/off/缺省）→ 对外 mode 名。 */
    const modeOfState = (state) => (state === 'on' ? 'all' : state === 'off' ? 'none' : 'inherit')

    /**
     * 把「来源」参数规范化成 rules.sources 里的键。
     * 既接受 id（"mcp:rea"）也接受 label（"rea"）。
     */
    const resolveSourceId = (input, agent) => {
      const index = ownerIndexNow()
      if (index === undefined) return input
      const { known } = viewFor(agent)
      for (const toolName of known) {
        const group = classify(toolName, index.owners, index.exact)
        if (group.id === input) return group.id
        if (String(group.label) === input) return group.id
      }
      return input
    }

    /**
     * 把「技能组」参数规范化成 rules.skills.sources 里的键。
     * 接受组 id 或显示名；找不到时原样返回，和工具侧一致。
     */
    const resolveSkillGroupId = (input, agent) => {
      const entry = entryFor(agent)
      for (const group of entry?.skillGroups ?? []) {
        if (group.id === input) return group.id
        if (group.label === input) return group.id
      }
      return input
    }

    child.effect(
      () =>
        child.tools.register(
          defineTool({
            name: 'tools_list',
            description:
              '列出工具与技能的启用情况及明细，包含当前被隐藏、模型看不到的那些。结果会列出每个组的条目名与开关状态；建议用 kind / filter / group 收窄范围，避免一次拉取过多。具体条目名可用 tools_set 打开或关闭。',
            parameters: {
              kind: {
                type: 'string',
                enum: ['all', 'tool', 'skill'],
                description: 'all（默认）工具和技能都列；tool 只列工具；skill 只列技能。',
              },
              filter: {
                type: 'string',
                enum: ['all', 'enabled', 'disabled'],
                description: 'all（默认）列全部；enabled 只列开着的；disabled 只列关着的。',
              },
              group: {
                type: 'string',
                description: '只列某个组：工具组或技能组的 id / 显示名，例如 "mcp:rea"、技能组 "@tt-a1i/archify-dsh"。',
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
                  groups: {
                    type: 'array',
                    required: true,
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        kind: { type: 'string', required: true },
                        id: { type: 'string', required: true },
                        label: { type: 'string', required: true },
                        mode: { type: 'string', required: true },
                        enabled: { type: 'integer', required: true },
                        hidden: { type: 'integer', required: true },
                        items: {
                          type: 'array',
                          required: true,
                          items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                              name: { type: 'string', required: true },
                              enabled: { type: 'boolean', required: true },
                            },
                          },
                        },
                      },
                    },
                  },
                  manageAvailable: { type: 'boolean', required: true },
                },
              },
              render: (_args, value) => {
                const lines = [`${value.total} 个条目：${value.enabled} 个启用、${value.hidden} 个关闭。`]
                for (const [kind, title] of [['tool', '工具组：'], ['skill', '技能组：']]) {
                  const groups = value.groups.filter((group) => group.kind === kind)
                  if (groups.length === 0) continue
                  lines.push('', title)
                  for (const group of groups) {
                    lines.push(`- ${group.label}（${group.id}，${group.mode}）：${group.enabled} 开 / ${group.hidden} 关`)
                    for (const item of group.items) {
                      lines.push(`  - ${item.name}：${item.enabled ? '开' : '关'}`)
                    }
                  }
                }
                lines.push(
                  '',
                  value.manageAvailable
                    ? '用 tools_set 打开或关闭具体条目或整组。'
                    : '管理工具本身被关掉了，需要术在界面恢复。',
                )
                return [{ type: 'text', text: lines.join('\n') }]
              },
            },
            execute(args, exec) {
              const index = ownerIndexNow()
              const { entry, key, known, hidden } = viewFor(exec.agent)
              const skillGroups = entry?.skillGroups ?? []
              if (known.length === 0 && skillGroups.length === 0) {
                throw new Error('tools_list: 这个会话还没有采到工具或技能清单（需要一次可见的步骤）')
              }
              const current = key === undefined ? { tools: { sources: {} } } : rulesFor(key)
              const toolSources = current.tools.sources ?? {}
              const kind = args.kind === 'tool' || args.kind === 'skill' ? args.kind : 'all'
              const filter = typeof args.filter === 'string' ? args.filter : 'all'
              const only = typeof args.group === 'string' && args.group.length > 0 ? args.group : undefined

              // 展平成行：工具来自快照，技能来自上次技能计划（含所有组）。
              const rows = []
              if (kind === 'all' || kind === 'tool') {
                for (const toolName of [...known].sort()) {
                  const group = index === undefined
                    ? { id: UNCLASSIFIED.id, label: '未归类' }
                    : classify(toolName, index.owners, index.exact)
                  rows.push({
                    kind: 'tool',
                    groupId: group.id,
                    groupLabel: String(group.label ?? group.id),
                    mode: modeOfState(toolSources[group.id]),
                    name: toolName,
                    enabled: !hidden.has(toolName),
                  })
                }
              }
              if (kind === 'all' || kind === 'skill') {
                for (const group of skillGroups) {
                  for (const item of group.items) {
                    rows.push({
                      kind: 'skill',
                      groupId: group.id,
                      groupLabel: group.label,
                      mode: group.mode,
                      name: item.name,
                      enabled: item.enabled,
                    })
                  }
                }
              }

              const filtered = rows.filter((row) => {
                if (filter === 'enabled' && !row.enabled) return false
                if (filter === 'disabled' && row.enabled) return false
                if (only !== undefined && row.groupId !== only && row.groupLabel !== only) return false
                return true
              })

              const buckets = new Map()
              for (const row of filtered) {
                const bucketKey = `${row.kind}:${row.groupId}`
                let bucket = buckets.get(bucketKey)
                if (bucket === undefined) {
                  bucket = {
                    kind: row.kind,
                    id: row.groupId,
                    label: row.groupLabel,
                    mode: row.mode,
                    enabled: 0,
                    hidden: 0,
                    items: [],
                  }
                  buckets.set(bucketKey, bucket)
                }
                if (row.enabled) bucket.enabled += 1
                else bucket.hidden += 1
                bucket.items.push({ name: row.name, enabled: row.enabled })
              }
              const groups = [...buckets.values()]
              for (const group of groups) {
                group.items.sort((left, right) => left.name.localeCompare(right.name))
              }
              const kindRank = (group) => (group.kind === 'tool' ? 0 : 1)
              groups.sort(
                (left, right) =>
                  kindRank(left) - kindRank(right) ||
                  right.enabled + right.hidden - (left.enabled + left.hidden) ||
                  left.id.localeCompare(right.id),
              )

              return Promise.resolve({
                total: filtered.length,
                enabled: filtered.filter((row) => row.enabled).length,
                hidden: filtered.filter((row) => !row.enabled).length,
                groups,
                manageAvailable: !hidden.has('tools_set'),
              })
            },
            presentCall: (args) => ({
              card: 'generic',
              title: 'List tools and skills',
              kind: 'read',
              rawInput: args,
            }),
          }),
        ),
      'dsh-preset-tuning.tool(tools_list)',
    )

    child.effect(
      () =>
        child.tools.register(
          defineTool({
            name: 'tools_set',
            description:
              '开关工具或技能。单个条目传 kind + name + enabled；整组传 kind + group + mode（all / none / inherit）。kind 为 tool 或 skill。单个条目只在所属组处于 inherit（单选）模式时有效——整组被设成 all 或 none 时，逐个开关没有意义。改动写进全局规则，永久生效。',
            parameters: {
              kind: {
                type: 'string',
                enum: ['tool', 'skill'],
                required: true,
                description: '要改的是工具（tool）还是技能（skill）。',
              },
              name: {
                type: 'string',
                description: '具体工具名或技能名，例如 "mcp__rea__open_binary" 或 "archify"。',
              },
              enabled: {
                type: 'boolean',
                description: '与 name 一起用：true 打开，false 关闭。',
              },
              group: {
                type: 'string',
                description: '工具组或技能组的 id / 显示名，与 mode 一起用，例如 "mcp:rea" 或 "@tt-a1i/archify-dsh"。',
              },
              mode: {
                type: 'string',
                enum: ['all', 'none', 'inherit'],
                description: '与 group 一起用：all 整组启用，none 整组关闭，inherit 回到单选（逐个条目算）。',
              },
            },
            output: {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  ok: { type: 'boolean', required: true },
                  kind: { type: 'string', required: true },
                  target: { type: 'string', required: true },
                  mode: { type: 'string', required: true },
                  detail: { type: 'string', required: true },
                },
              },
              render: (_args, value) => [{ type: 'text', text: value.detail }],
            },
            execute(args, exec) {
              const { entry, key, known, hidden } = viewFor(exec.agent)
              if (key === undefined) {
                throw new Error('tools_set: 这个会话没有关联的 preset，规则无处持久化')
              }
              const kind = args.kind
              if (kind !== 'tool' && kind !== 'skill') {
                throw new Error('tools_set: kind 必须是 "tool" 或 "skill"')
              }
              const isGroupMode = typeof args.group === 'string' && args.group.length > 0
              const isNameMode = typeof args.name === 'string' && args.name.length > 0
              if (!isGroupMode && !isNameMode) {
                throw new Error('tools_set: 要么传 name + enabled，要么传 group + mode')
              }
              if (isGroupMode && isNameMode) {
                throw new Error('tools_set: name 和 group 不能同时传')
              }

              // setRules 收的是整个 key 的规则（{ tools, skills }），不是单个对象。
              // 传错会把 rules.json 写成扁平结构，读取侧判定「没配规则」→ 退回内联默认值，
              // sources 里的整组开关会凭空失效。所以必须取完整规则，只替换要改的那一层。
              const full = service.getRules(key) ?? {}
              const currentRules = rulesFor(key)
              const currentTools = normalizeTools(full.tools ?? currentRules.tools, `rules["${key}"].tools`)
              const currentSkills = normalizeSkills(full.skills ?? currentRules.skills, `rules["${key}"].skills`)
              const nextTools = {
                ...currentTools,
                deny: [...currentTools.deny],
                allow: [...currentTools.allow],
                except: [...currentTools.except],
                sources: { ...currentTools.sources },
              }
              const nextSkills = {
                ...currentSkills,
                deny: [...currentSkills.deny],
                sources: { ...currentSkills.sources },
              }

              // ── 整组 ────────────────────────────────────────────────────────
              if (isGroupMode) {
                const mode = args.mode
                if (mode !== 'all' && mode !== 'none' && mode !== 'inherit') {
                  throw new Error('tools_set: 传 group 时必须同时给 mode（all / none / inherit）')
                }
                if (kind === 'tool') {
                  const sourceId = resolveSourceId(args.group, exec.agent)
                  if (mode === 'inherit') delete nextTools.sources[sourceId]
                  else nextTools.sources[sourceId] = mode === 'all' ? 'on' : 'off'
                  const { persisted } = service.setRules(key, { ...full, tools: nextTools, skills: nextSkills })
                  return Promise.resolve({
                    ok: true,
                    kind,
                    target: sourceId,
                    mode,
                    detail: `工具组 ${sourceId} 已设为 ${mode}${persisted ? '' : '（仅内存，未能写盘）'}。整组模式下逐个工具开关无效。`,
                  })
                }
                const groupId = resolveSkillGroupId(args.group, exec.agent)
                if (mode === 'inherit') delete nextSkills.sources[groupId]
                else nextSkills.sources[groupId] = mode === 'all' ? 'on' : 'off'
                const { persisted } = service.setRules(key, { ...full, tools: nextTools, skills: nextSkills })
                return Promise.resolve({
                  ok: true,
                  kind,
                  target: groupId,
                  mode,
                  detail: `技能组 ${groupId} 已设为 ${mode}${persisted ? '' : '（仅内存，未能写盘）'}。整组模式下逐个技能开关无效。`,
                })
              }

              // ── 单个条目 ────────────────────────────────────────────────────
              if (typeof args.enabled !== 'boolean') {
                throw new Error('tools_set: 传 name 时必须同时给 enabled（true / false）')
              }

              if (kind === 'tool') {
                const toolName = args.name
                if (!known.includes(toolName)) {
                  throw new Error(`tools_set: 不认识工具 "${toolName}"，先用 tools_list 查准确名字`)
                }
                const index = ownerIndexNow()
                const group = index === undefined
                  ? { id: UNCLASSIFIED.id }
                  : classify(toolName, index.owners, index.exact)
                const sourceMode = nextTools.sources[group.id]
                if (sourceMode === 'on' || sourceMode === 'off') {
                  throw new Error(
                    `tools_set: 工具组 ${group.id} 正处在整组模式（${sourceMode === 'on' ? 'all' : 'none'}），` +
                      '单个工具开关不会生效。先把它设回 inherit（单选），再逐个调。',
                  )
                }
                const currentlyEnabled = !hidden.has(toolName)
                if (args.enabled === currentlyEnabled) {
                  return Promise.resolve({
                    ok: true,
                    kind,
                    target: toolName,
                    mode: 'item',
                    detail: `${toolName} 本来就是${currentlyEnabled ? '开' : '关'}着的，没有改动。`,
                  })
                }
                if (args.enabled) {
                  if (!nextTools.except.includes(toolName)) nextTools.except.push(toolName)
                  nextTools.deny = nextTools.deny.filter((pattern) => pattern !== toolName)
                } else {
                  nextTools.except = nextTools.except.filter((pattern) => pattern !== toolName)
                  if (!nextTools.deny.includes(toolName)) nextTools.deny.push(toolName)
                }
                const { persisted } = service.setRules(key, { ...full, tools: nextTools, skills: nextSkills })
                return Promise.resolve({
                  ok: true,
                  kind,
                  target: toolName,
                  mode: 'item',
                  detail: `${toolName} 已${args.enabled ? '打开' : '关闭'}${persisted ? '' : '（仅内存，未能写盘）'}。`,
                })
              }

              // ── 单个技能 ────────────────────────────────────────────────────
              const skillName = args.name
              let skillGroup
              let skillItem
              for (const group of entry?.skillGroups ?? []) {
                const found = group.items.find((item) => item.name === skillName)
                if (found !== undefined) {
                  skillGroup = group
                  skillItem = found
                  break
                }
              }
              if (skillGroup === undefined || skillItem === undefined) {
                throw new Error(`tools_set: 不认识技能 "${skillName}"，先用 tools_list 查准确名字`)
              }
              const skillSourceMode = nextSkills.sources[skillGroup.id]
              if (skillSourceMode === 'on' || skillSourceMode === 'off') {
                throw new Error(
                  `tools_set: 技能组 ${skillGroup.id} 正处在整组模式（${skillSourceMode === 'on' ? 'all' : 'none'}），` +
                    '单个技能开关不会生效。先把它设回 inherit（单选），再逐个调。',
                )
              }
              const currentlyEnabled = skillItem.enabled
              if (args.enabled === currentlyEnabled) {
                return Promise.resolve({
                  ok: true,
                  kind,
                  target: skillName,
                  mode: 'item',
                  detail: `${skillName} 本来就是${currentlyEnabled ? '开' : '关'}着的，没有改动。`,
                })
              }
              if (args.enabled) {
                nextSkills.deny = nextSkills.deny.filter((name) => name !== skillName)
              } else if (!nextSkills.deny.includes(skillName)) {
                nextSkills.deny.push(skillName)
              }
              const { persisted } = service.setRules(key, { ...full, tools: nextTools, skills: nextSkills })
              return Promise.resolve({
                ok: true,
                kind,
                target: skillName,
                mode: 'item',
                detail: `${skillName} 已${args.enabled ? '打开' : '关闭'}${persisted ? '' : '（仅内存，未能写盘）'}。`,
              })
            },
            presentCall: (args) => ({
              card: 'generic',
              title: 'Set tool or skill state',
              kind: 'other',
              rawInput: args,
            }),
          }),
        ),
      'dsh-preset-tuning.tool(tools_set)',
    )
  }

  // ── 处理插件加载前就已经存在的 agent（重载/热装时）────────────────────────
  const scanExisting = () => {
    try {
      const agentsService = ctx.get('agents')
      if (agentsService !== undefined && typeof agentsService.list === 'function') {
        for (const agent of agentsService.list()) applyAgent(agent)
      }
    } catch (error) {
      warn(`扫描已有 agent 失败：${String(error)}`)
    }
  }
  if (ctx.get('agents') !== undefined) scanExisting()
  else ctx.inject(['agents'], () => scanExisting())

  return { collectInventory }
}
