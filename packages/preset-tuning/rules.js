/**
 * dsh-preset-tuning —— 纯规则工具
 *
 * 这里只放不依赖 DSH 服务的纯函数：规则归一化、glob 编译、工具清单读取、
 * 「规则 + 当前工具清单 → 掩码」的计算。
 *
 * Host 运行期（runtime.js）与旧 preset 兼容层（preset.js）共用这一份，
 * 避免同一套匹配语义散落多处。
 */

import { classify } from './owners.js'

/** 段落默认顺序。第一方段落：identity −1000、persona 0、后缀 10200。 */
export const DEFAULT_SECTION_ORDER = 700

/**
 * 工具可用性说明的段落名。
 *
 * 全局唯一：Host 运行期在 profile 平面注册这一段落，按 agent 现算文本；
 * 不要在 preset 行里再注册同名段落（同层重复会抛错）。
 */
export const NOTICE_SECTION = 'preset-tuning:notice'

/**
 * 把一个值规范成字符串数组。
 * @param {unknown} value - 原始配置值。
 * @param {string} label - 报错时用的字段路径。
 * @returns {string[]} 规范化后的数组。
 */
export function asStringArray(value, label) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new TypeError(`dsh-preset-tuning: ${label} 必须是字符串数组`)
  }
  return value.map((item, index) => {
    if (typeof item !== 'string' || item.length === 0) {
      throw new TypeError(`dsh-preset-tuning: ${label}[${index}] 必须是非空字符串`)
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
export function globToRegExp(pattern) {
  let source = '^'
  for (const char of pattern) {
    if (char === '*') source += '.*'
    else if (char === '?') source += '.'
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`${source}$`)
}

/**
 * 归一化来源级三态。只接受 'on' / 'off'，其它值（含 'inherit'）一律丢弃，
 * 因为「没有这一条」就是常规状态——不必显式写出来。
 * @param {unknown} raw - 原始形状。
 * @param {string} label - 报错时用的字段前缀。
 * @returns {Record<string, 'on'|'off'>}
 */
export function normalizeSources(raw, label) {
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
 * 归一化「工具规则」这一小段配置。
 * @param {unknown} raw - `{ deny, allow, except, sources, dryRun }` 的原始形状。
 * @param {string} label - 报错时用的字段前缀。
 * @returns {{deny: string[], allow: string[], except: string[], sources: Record<string, 'on'|'off'>, dryRun: boolean}}
 */
export function normalizeTools(raw, label) {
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
    sources: normalizeSources(value.sources, `${label}.sources`),
    // 试运行：只算账不落刀，用来验证规则匹配是否符合预期。
    dryRun: value.dryRun === true,
  }
}

/**
 * 归一化「技能规则」：逐个技能的 deny 名单 + 按组的来源级三态。
 *
 * `sources` 的键是技能组的 id（与界面里的 skillGroups[].id 一致：技能的包名，
 * 推不出来时是 provider）。值同 tools.sources：'on' 整组放出、'off' 整组隐藏；
 * 没有这一条就是常规（按 deny 逐个算）。
 *
 * @param {unknown} raw - `{ deny, sources }` 的原始形状。
 * @param {string} label - 报错时用的字段前缀。
 * @returns {{deny: string[], sources: Record<string, 'on'|'off'>}}
 */
export function normalizeSkills(raw, label) {
  const value = raw ?? {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`dsh-preset-tuning: ${label} 必须是对象`)
  }
  return {
    deny: asStringArray(value.deny, `${label}.deny`),
    sources: normalizeSources(value.sources, `${label}.sources`),
  }
}

/**
 * 把一组 glob 规则编译成匹配器。
 * @param {object} rules - 归一化后的工具规则。
 * @returns {{deny: RegExp[], allow: RegExp[], except: RegExp[]}} 编译结果。
 */
export function compileRules(rules) {
  return {
    deny: rules.deny.map(globToRegExp),
    allow: rules.allow.map(globToRegExp),
    except: (rules.except ?? []).map(globToRegExp),
  }
}

/**
 * 取得一个作用域当前能看到的全部工具名（遮蔽前）。
 *
 * DSH 0.3.0 起 `view(scope)` 和 `schemas(scope)` 都已移除；
 * `names(scope)` 返回 `{ restrictable: Set, known: Set }`——`known` 是
 * 继承层（全局 + 祖先作用域）∪ 自身作用域，正是遮蔽前的全集。
 * 旧的两个分支留作 0.2.x 兼容。
 *
 * @param {object} tools - 工具注册表服务。
 * @param {object} scope - 作用域键（agent 对象本身，或 preset 代际的 scope key）。
 * @returns {string[]} 工具名列表。
 */
export function knownToolNames(tools, scope) {
  try {
    if (typeof tools.names === 'function') {
      const result = tools.names(scope)
      if (result !== undefined && result !== null && result.known !== undefined) {
        return [...result.known]
      }
    }
  } catch {
    // 新接口不可用时继续尝试旧接口。
  }
  try {
    if (typeof tools.view === 'function') {
      const view = tools.view(scope)
      if (view !== undefined && view.knownNames !== undefined) {
        return [...view.knownNames]
      }
    }
  } catch {
    // 内部方法不可用时静默降级。
  }
  try {
    if (typeof tools.schemas === 'function') {
      const schemas = tools.schemas(scope)
      if (Array.isArray(schemas)) return schemas.map((entry) => entry.name)
    }
  } catch {
    // 同上。
  }
  return []
}

/**
 * 从技能指令文件路径反推它属于哪个包。
 * 形如 …/node_modules/@tt-a1i/archify-dsh/skills/archify/SKILL.md → "@tt-a1i/archify-dsh"。
 * @param {string | undefined} filePath - 技能指令文件的绝对路径。
 * @returns {string | undefined} 包名，推不出来时为 undefined。
 */
export function packageFromPath(filePath) {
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
 * 算一个技能的组 id（与界面 skillGroups 的分组口径一致）。
 * 优先从技能文件路径反推所属包名，推不出来时退回技能 provider，最后是 unknown。
 * @param {object} skill - 技能清单条目（真身，不是我们注册的影子）。
 * @returns {string} 组 id。
 */
export function skillGroupOf(skill) {
  return String(packageFromPath(skill?.path) ?? skill?.provider ?? 'unknown')
}

/**
 * 把技能清单 + 技能规则算成「组 + 条目可见性 + 需要隐藏的名字」。
 *
 * 归属必须用全局层的真身：生效清单里被隐藏的技能会读成我们注册的影子
 * （source: runtime、没有 path/provider），不能拿它来分组。
 *
 * @param {object[]} effective - 该 agent 的生效技能清单。
 * @param {object[]} global - 全局层技能清单（真身）。
 * @param {{deny: string[], sources: Record<string, 'on'|'off'>}} skillRules - 归一化后的 skills 规则。
 * @returns {{
 *   groups: Array<{ id: string, label: string, mode: 'all'|'none'|'inherit', items: Array<{ name: string, enabled: boolean }>, enabled: number, hidden: number }>,
 *   hidden: string[],
 * }} 技能计划。
 */
export function skillPlan(effective, global, skillRules) {
  const originals = new Map(global.map((item) => [item.name, item]))
  const groupOf = new Map()
  const ordered = []
  const seen = new Set()
  for (const item of effective) {
    if (seen.has(item.name)) continue
    seen.add(item.name)
    const real = item.source === 'runtime' ? originals.get(item.name) ?? item : item
    const groupId = skillGroupOf(real)
    groupOf.set(item.name, groupId)
    ordered.push({ name: item.name, groupId })
  }

  const deny = new Set(skillRules.deny ?? [])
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
  const hiddenSet = new Set(hidden)

  const buckets = new Map()
  for (const item of ordered) {
    let bucket = buckets.get(item.groupId)
    if (bucket === undefined) {
      const state = sources[item.groupId]
      bucket = {
        id: item.groupId,
        label: item.groupId,
        mode: state === 'on' ? 'all' : state === 'off' ? 'none' : 'inherit',
        items: [],
        enabled: 0,
        hidden: 0,
      }
      buckets.set(item.groupId, bucket)
    }
    const enabled = !hiddenSet.has(item.name)
    bucket.items.push({ name: item.name, enabled })
    if (enabled) bucket.enabled += 1
    else bucket.hidden += 1
  }

  const groups = [...buckets.values()].sort((left, right) => left.id.localeCompare(right.id))
  for (const group of groups) {
    group.items.sort((left, right) => left.name.localeCompare(right.name))
  }
  return { groups, hidden }
}

/**
 * 把「规则 + 当前工具清单」算成一份掩码计划。
 *
 * 纯函数：不调用 restrict()、不读写文件。Host 运行期用它施加掩码，清单读取用它
 * 计算「开着/关着」而不用真的改会话状态。
 *
 * @param {object} input - 输入。
 * @param {object} input.rules - 归一化后的工具规则。
 * @param {{deny: RegExp[], allow: RegExp[], except: RegExp[]}} input.matchers - compileRules() 的结果。
 * @param {string[]} input.known - 遮蔽前的工具名全集。
 * @param {{owners: object, exact: Map<string, object>} | undefined} input.ownerIndex - 归属表；缺失时跳过来源级开关。
 * @param {(message: string) => void} [input.warn] - 告警回调（匹配不到任何工具等）。
 * @returns {{filter: {deny?: string[], allow?: string[]}, hidden: string[]}} 掩码与最终隐藏集合。
 */
export function computeToolPlan({ rules, matchers, known, ownerIndex, warn }) {
  const warnOnce = typeof warn === 'function' ? warn : () => {}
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
      warnOnce(`tools.deny[${index}] "${rules.deny[index]}" 没有匹配到任何工具`)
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
      warnOnce(`tools.allow[${index}] "${rules.allow[index]}" 没有匹配到任何工具`)
    }
  })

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
    if (ownerIndex === undefined) {
      warnOnce('来源级开关应用失败，已忽略：读不到归属表')
    } else {
      try {
        for (const toolName of known) {
          const state = sourceStates[classify(toolName, ownerIndex.owners, ownerIndex.exact).id]
          if (state === 'off') {
            deny.add(toolName)
          } else if (state === 'on') {
            deny.delete(toolName)
            // 配了 allow 时，'on' 也要把名字放进保留集，否则仍会被 allow 漏掉。
            if (matchers.allow.length > 0) keep.add(toolName)
          }
        }
      } catch (error) {
        warnOnce(`来源级开关应用失败，已忽略：${String(error)}`)
      }
    }
  }

  if (deny.size > 0) filter.deny = [...deny]
  if (matchers.allow.length > 0) {
    if (keep.size === 0) {
      warnOnce('配置了 tools.allow 但没有匹配到任何工具，已跳过 allow 掩码（否则会清空全部工具）')
    } else {
      filter.allow = [...keep]
    }
  }

  // 记下「算完规则之后，这个名字到底看不看得见」。
  // 两条隐藏途径都要算进来：被 deny 命中的，以及配了 allow 却没被选中的。
  const allowConfigured = filter.allow !== undefined
  const hidden = []
  for (const toolName of known) {
    if (deny.has(toolName)) hidden.push(toolName)
    else if (allowConfigured && !keep.has(toolName)) hidden.push(toolName)
  }
  return { filter, hidden }
}
