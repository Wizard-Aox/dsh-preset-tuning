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
   * @type {Map<object, { key: string, known: string[], hidden: string[], enabled: string[], disposeMask?: () => void, disposeSkills: Array<() => void> }>}
   */
  const agents = new Map()
  /** @type {Map<string, Set<object>>} preset id → 该 preset 的活跃 agent */
  const byKey = new Map()

  /** @param {string} message - 告警内容。 */
  const warn = (message) => ctx.logger.warn(`dsh-preset-tuning: ${message}`)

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
      dispose()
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
        dispose()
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
   * 计算一个技能的组 id（与 index.js 里 skillGroups 的分组口径一致）。
   * @param {object} skill - 技能清单条目（真身）。
   * @returns {string} 组 id。
   */
  function skillGroupOf(skill) {
    return String(packageFromPath(skill.path) ?? skill.provider ?? 'unknown')
  }

  /**
   * 按当前规则计算某个 agent 里应被隐藏的技能名。
   *
   * 组级三态优先：'off' 整组隐藏、'on' 整组放出；缺省按逐个技能的 deny 名单算。
   * 注意用全局层的真身找技能组——生效清单里被隐藏的技能会读成我们注册的影子
   * （source: runtime、没有 path/provider），不能拿它来分组。
   *
   * @param {object[]} effective - 该 agent 的生效清单。
   * @param {object[]} global - 全局层清单。
   * @param {object} skillRules - 归一化后的 skills 规则。
   * @returns {string[]} 要注册影子的技能名。
   */
  function hiddenSkillNames(effective, global, skillRules) {
    const originals = new Map(global.map((item) => [item.name, item]))
    const groupOf = new Map()
    for (const item of effective) {
      const real = item.source === 'runtime' ? originals.get(item.name) ?? item : item
      groupOf.set(item.name, skillGroupOf(real))
    }
    const deny = new Set(skillRules.deny)
    const sources = skillRules.sources ?? {}
    const candidateNames = new Set([...groupOf.keys(), ...deny])
    const hidden = []
    for (const name of candidateNames) {
      const groupId = groupOf.get(name)
      const state = groupId === undefined ? undefined : sources[groupId]
      if (state === 'off') hidden.push(name)
      else if (state === 'on') continue
      else if (deny.has(name)) hidden.push(name)
    }
    return hidden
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
      return
    }
    let effective
    let global
    try {
      ;[effective, global] = await Promise.all([skills.list({ scope: agent }), skills.list({})])
    } catch (error) {
      warn(`读取技能清单失败，技能隐藏规则未更新：${String(error)}`)
      return
    }
    // 异步等待期间规则可能又变了，或 agent 已销毁——丢弃过期结果。
    if (agents.get(agent) !== entry || entry.skillGeneration !== generation) return

    const hiddenNames = hiddenSkillNames(effective, global, rules.skills)
    // 先撤掉旧影子再注册新影子：同一作用域下同名 runtime 技能先到先得，
    // 旧的还在时新注册会被忽略并打警告。
    disposeSkillShadows(entry)
    for (const skillName of hiddenNames) {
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
    const known = knownToolNames(tools, agent)
    if (known.length === 0) {
      entry.known = []
      entry.hidden = []
      entry.enabled = []
      const hasRules = rules.tools.deny.length > 0 || rules.tools.allow.length > 0 || rules.tools.except.length > 0
      if (hasRules) warn('读不到工具清单，跳过工具过滤（配置未生效）')
      return
    }

    const plan = planFor(key, known)
    entry.known = known
    entry.hidden = plan.hidden
    const hiddenSet = new Set(plan.hidden)
    entry.enabled = known.filter((toolName) => !hiddenSet.has(toolName))

    if (plan.filter.deny === undefined && plan.filter.allow === undefined) {
      ctx.logger.debug?.(`dsh-preset-tuning: preset "${key}" 没有需要改动的工具`)
      return
    }

    const summary =
      `隐藏 ${plan.filter.deny?.length ?? 0} 个工具` +
      `${plan.filter.allow === undefined ? '' : `，只保留 ${plan.filter.allow.length} 个`}`

    if (plan.rules.tools.dryRun) {
      ctx.logger.info(`dsh-preset-tuning: [dryRun] 将${summary}（preset "${key}"，agent ${agent.id ?? '?'}）`)
      return
    }

    entry.disposeMask = tools.restrict(plan.filter)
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
          disposeMask: undefined,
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
      } else {
        disposeMask(entry)
      }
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
   * 生成「工具可用性说明」文本（按 agent 现算）。
   * @param {object} agent - 求值时的 agent。
   * @returns {string} 说明文本；没有隐藏工具时为空串。
   */
  function noticeText(agent) {
    const entry = agent === undefined || agent === null ? undefined : agents.get(agent)
    const hidden = entry?.hidden ?? []
    if (hidden.length === 0) return ''
    const known = entry?.known ?? []
    const hiddenSet = new Set(hidden)

    let owners
    let exact
    try {
      owners = loadOwners()
      exact = buildExact(owners)
    } catch {
      owners = { groups: [], generated: {} }
      exact = new Map()
    }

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

    const trimmedGroups = [...perSource].filter(([, bucket]) => bucket.hidden > 0)
    trimmedGroups.sort(
      (left, right) => right[1].total - right[1].hidden - (left[1].total - left[1].hidden),
    )
    const parts = trimmedGroups
      .map(([label, bucket]) => `${label} ${bucket.total - bucket.hidden}/${bucket.total}`)
      .join('、')

    const untouched = perSource.size - trimmedGroups.length
    const rest = untouched > 0 ? `；其余 ${untouched} 组未改动` : ''

    const total = known.length
    const available = total - hidden.length
    const manageGone = hiddenSet.has('tools_set')
    const tail = manageGone ? '\n（管理工具已关闭，需要术在「能力调优」页恢复）' : ''

    return `# 工具可用性说明\n\n可用工具（${available}/${total}）\n已删减：${parts}${rest}${tail}`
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
        const [effective, global] = await Promise.all([
          skillsService.list({ scope }),
          skillsService.list({}),
        ])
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
    /** 当前 agent 的已知工具与隐藏集合。 */
    const viewFor = (agent) => {
      const entry = agent === undefined || agent === null ? undefined : agents.get(agent)
      return {
        key: entry?.key,
        known: entry?.known ?? [],
        hidden: new Set(entry?.hidden ?? []),
      }
    }

    /** 归属表；读不到就返回 undefined，调用方按「未归类」处理。 */
    const ownerIndexNow = () => ownerIndex()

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

    child.effect(
      () =>
        child.tools.register(
          defineTool({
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
              const index = ownerIndexNow()
              const { key, known, hidden } = viewFor(exec.agent)
              if (known.length === 0) {
                throw new Error('tools_list: 这个会话还没有采到工具清单（需要一次工具可见的步骤）')
              }
              const sources = key === undefined ? {} : rulesFor(key).tools.sources ?? {}
              const modeOf = (sourceId) => {
                const state = sources[sourceId]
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

    child.effect(
      () =>
        child.tools.register(
          defineTool({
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
              const { key, known, hidden } = viewFor(exec.agent)
              if (key === undefined) {
                throw new Error('tools_set: 这个会话没有关联的 preset，规则无处持久化')
              }
              const isSourceMode = typeof args.source === 'string' && args.source.length > 0
              const isToolMode = typeof args.tool === 'string' && args.tool.length > 0
              if (!isSourceMode && !isToolMode) {
                throw new Error('tools_set: 要么传 tool + enabled，要么传 source + mode')
              }

              // setRules 收的是整个 key 的规则（{ tools, skills }），不是 tools 对象本身。
              // 传错会把 rules.json 写成扁平结构，读取侧判定「没配规则」→ 退回内联默认值，
              // sources 里的整组开关会凭空失效。所以必须取完整规则，只替换 tools 这一层。
              const full = service.getRules(key) ?? {}
              const currentRules = rulesFor(key)
              const currentTools = normalizeTools(full.tools ?? currentRules.tools, `rules["${key}"].tools`)
              const next = {
                ...currentTools,
                deny: [...currentTools.deny],
                allow: [...currentTools.allow],
                except: [...currentTools.except],
                sources: { ...currentTools.sources },
              }
              const skills = full.skills ?? currentRules.skills

              // ── 整组 ────────────────────────────────────────────────────────
              if (isSourceMode) {
                const mode = args.mode
                if (mode !== 'all' && mode !== 'none' && mode !== 'inherit') {
                  throw new Error('tools_set: 传 source 时必须同时给 mode（all / none / inherit）')
                }
                const sourceId = resolveSourceId(args.source, exec.agent)
                if (mode === 'inherit') delete next.sources[sourceId]
                else next.sources[sourceId] = mode === 'all' ? 'on' : 'off'
                const { persisted } = service.setRules(key, { ...full, tools: next, skills })
                return Promise.resolve({
                  ok: true,
                  target: sourceId,
                  mode,
                  detail: `来源 ${sourceId} 已设为 ${mode}${persisted ? '' : '（仅内存，未能写盘）'}。整组模式下逐个工具开关无效。`,
                })
              }

              // ── 单个工具 ────────────────────────────────────────────────────
              const toolName = args.tool
              if (typeof args.enabled !== 'boolean') {
                throw new Error('tools_set: 传 tool 时必须同时给 enabled（true / false）')
              }
              if (!known.includes(toolName)) {
                throw new Error(`tools_set: 不认识工具 "${toolName}"，先用 tools_list 查准确名字`)
              }
              const index = ownerIndexNow()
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

              const { persisted } = service.setRules(key, { ...full, tools: next, skills })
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
