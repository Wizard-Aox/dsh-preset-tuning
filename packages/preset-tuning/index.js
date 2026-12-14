/**
 * tuning-registry —— Host 平面的调优服务
 *
 * 它持有三样东西，并把它们提供给预设插件和（将来的）配置界面：
 *
 *   1. 规则        按 key 分组，来自 $DSH_HOME/preset-tuning.json
 *   2. 工具清单    按 key 分组，由各预设插件主动上报
 *   3. 基线快照    每份清单上一次的样子，用于标出 [新增] / [失效]
 *
 * ── 为什么要有这一层 ────────────────────────────────────────────────────────
 *
 * 规则原来内联在 preset 的 YAML 里。那样改一次要等重组 + 新会话，因为规则属于
 * 「组合」，而组合在会话创建时就被钉住了。搬到 Host 服务之后，规则变成运行时状态：
 * 改文件 → 服务通知订阅者 → 预设插件撤销旧掩码、施加新掩码 → 连正在聊的会话都立刻变。
 *
 * 而且这也是配置界面的地基：客户端半侧只能挂在 profile 平面，只有通过共享的 Host
 * 服务才能和 preset 层的插件对话。
 *
 * ── 归属与基线 ──────────────────────────────────────────────────────────────
 *
 * 工具和"哪个插件提供的"之间没有系统级记录（dsh-tools 只存 名字→定义）。
 * 所以归属来自 $DSH_HOME/preset-tuning.owners.json 这张人工维护的表；
 * MCP 工具则按 mcp__<server>__ 前缀自动归组。没登记的工具进「未归类」，仍可配置。
 *
 * 基线是"上次看到的清单"。没有它，就回答不了"为什么工具莫名少了一部分"。
 * 基线只在明确确认时更新，不会因为读一次就自动前移——否则标记会立刻消失。
 */

import { mkdirSync, readFileSync, writeFileSync, renameSync, watch } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { defaultRoots, scanOwners } from './owners-scan.js'
// 归属逻辑与 preset.js 共用一份：配置界面按它分组，运行期按它做「来源级三态」。
import { UNCLASSIFIED, buildExact, classify, loadOwners } from './owners.js'
// 规则相关的纯函数与运行期（runtime.js）共用一份。
import { globToRegExp } from './rules.js'
import { installTuningRuntime } from './runtime.js'

/** 自动补扫的最小间隔，避免每次打开页面都全盘扫描。 */
const SCAN_COOLDOWN_MS = 60_000

/** Loader 诊断里显示的插件名。 */
const name = 'tuning-registry'

/**
 * 依赖的服务。
 *
 * connection 是给配置界面的 HTTP 端点用的（合并 dsh-tuning-ui 之后才需要）。
 * 注意不要在这里列 tuningRegistry——那是本插件自己 provide 的，列进来就成了自依赖。
 * 端点那边直接用本地 service 变量。
 */
const inject = ['connection']

/** 默认文件位置：本插件在 $DSH_HOME/plugins/ 下，上一级就是 $DSH_HOME。 */
/**
 * 运行时数据目录：`$DSH_HOME/preset-tuning/`。
 *
 * 跟随 DSH 的路径约定——从 home 派生自己的子目录，而不是把文件摊在 home 根目录
 * （官方 `dsh-home-paths` 的做法就是 `dshHomePath('settings')` 这种形式）。
 * 优先级：`$DSH_HOME` > `~/.dsh`，空白值视为未设置。
 */
const DATA_DIR = join(
  (() => {
    const configured = process.env.DSH_HOME
    if (typeof configured === 'string' && configured.trim().length > 0) return configured.trim()
    return join(homedir(), '.dsh')
  })(),
  'preset-tuning',
)
const DEFAULT_RULES_FILE = join(DATA_DIR, 'rules.json')
const OWNERS_FILE = join(DATA_DIR, 'owners.json')
/** 静态扫描生成的「工具 → 组」映射，由 tools/gen-owners.mjs 或自动补扫产出。 */
const GENERATED_FILE = join(DATA_DIR, 'owners.generated.json')
const STATE_FILE = join(DATA_DIR, 'state.json')

/** 读一份 JSON 文件；失败返回 undefined 并交给调用方决定怎么记录。 */
function readJson(url) {
  try {
    return { value: JSON.parse(readFileSync(url, 'utf8')) }
  } catch (error) {
    return { error }
  }
}

/** 原子写：先写临时文件再改名，避免读到写了一半的内容。 */
function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  writeFileSync(temp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(temp, file)
}

/**
 * 挂载入口。
 *
 * @param {object} ctx - Host 平面的插件上下文。
 * @param {object} [rawConfig] - Loader 配置。
 */
function apply(ctx, rawConfig) {
  const config = rawConfig ?? {}
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('tuning-registry: config 必须是对象')
  }
  if (config.file !== undefined && typeof config.file !== 'string') {
    throw new TypeError('tuning-registry: config.file 必须是字符串')
  }
  const rulesFile = typeof config.file === 'string' && config.file.length > 0
    ? resolve(config.file)
    : DEFAULT_RULES_FILE

  /** @type {Map<string, object>} key → 规则（原始 JSON 形状） */
  const rules = new Map()
  /** @type {Map<string, Set<(rules: object | undefined) => void>>} key → 规则订阅者 */
  const listeners = new Map()
  /** @type {Map<string, () => string[]>} key → 上报工具清单的回调 */
  const inventories = new Map()
  /** @type {Map<string, object>} key → 内联默认规则（rules.json 缺该键时兜底） */
  const defaults = new Map()
  /** @type {Set<(key: string) => void>} 任何键的规则变化观察者 */
  const ruleWatchers = new Set()
  /** @type {null | { collectInventory: (key: string) => Promise<object | undefined> }} */
  let runtime = null

  /** 某个键当前生效的规则：rules.json 优先，缺省回退到内联默认值。 */
  function effectiveRules(key) {
    return rules.get(key) ?? defaults.get(key)
  }

  /** 取某个键的清单提供者：显式声明的优先，否则用 Host 运行期。 */
  function providerFor(key) {
    const direct = inventories.get(key)
    if (direct !== undefined) return direct
    if (runtime !== null && typeof runtime.collectInventory === 'function') {
      return () => runtime.collectInventory(key)
    }
    return undefined
  }

  /** 重新加载规则文件。失败时保留上一次成功的内容。 */
  function reload() {
    const { value, error } = readJson(rulesFile)
    if (error !== undefined) {
      if (error?.code === 'ENOENT') {
        ctx.logger.info(`tuning-registry: 规则文件尚未创建（${rulesFile}）`)
      } else {
        // 解析失败/b 读取失败都保留旧规则：一次手滑不该让所有会话失去过滤。
        ctx.logger.warn(`tuning-registry: 规则文件不可用，已保留上一次的规则：${String(error)}`)
      }
      return false
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      ctx.logger.warn('tuning-registry: 规则文件顶层必须是对象，已保留上一次的规则')
      return false
    }
    rules.clear()
    for (const [key, entry] of Object.entries(value)) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        ctx.logger.warn(`tuning-registry: 键 "${key}" 的值不是对象，已跳过`)
        continue
      }
      rules.set(key, entry)
    }
    ctx.logger.info(`tuning-registry: 已加载 ${rules.size} 组规则`)
    return true
  }

  /** 把某个键的当前规则推给它的订阅者。 */
  function notify(key) {
    const value = effectiveRules(key)
    const set = listeners.get(key)
    if (set !== undefined) {
      for (const handler of [...set]) {
        try {
          handler(value)
        } catch (error) {
          ctx.logger.warn(`tuning-registry: 订阅者处理 "${key}" 时失败：${String(error)}`)
        }
      }
    }
    for (const watcher of [...ruleWatchers]) {
      try {
        watcher(key)
      } catch (error) {
        ctx.logger.warn(`tuning-registry: 规则观察者处理 "${key}" 时失败：${String(error)}`)
      }
    }
  }

  /** 补扫冷却，避免每次打开页面都全盘扫一遍。 */
  let lastScanAt = 0
  let scanning = false

  /**
   * 重新扫描安装目录并刷新生成表。
   * 只在发现归不了类的工具时调用——那通常意味着刚装了新插件。
   * @returns {Promise<boolean>} 是否真的刷新了。
   */
  async function rescanOwners() {
    if (scanning) return false
    if (Date.now() - lastScanAt < SCAN_COOLDOWN_MS) return false
    scanning = true
    lastScanAt = Date.now()
    try {
      const dshHome = dirname(DATA_DIR)
      const roots = defaultRoots(dshHome.replace(/[\\/]$/, ''))
      if (roots.length === 0) return false
      const { tools, packageCount } = await scanOwners(roots)
      const sorted = Object.fromEntries(Object.entries(tools).sort(([a], [b]) => a.localeCompare(b)))
      writeJsonAtomic(GENERATED_FILE, {
        generatedAt: new Date().toISOString(),
        note: '由 tuning-registry 自动补扫生成，不要手改。',
        roots,
        toolCount: Object.keys(sorted).length,
        packageCount,
        tools: sorted,
      })
      ctx.logger.info(`tuning-registry: 归属表已自动补扫（${packageCount} 个包，${Object.keys(sorted).length} 个工具）`)
      return true
    } catch (error) {
      ctx.logger.warn(`tuning-registry: 自动补扫失败：${String(error)}`)
      return false
    } finally {
      scanning = false
    }
  }

  /** 读基线快照。 */
  function loadState() {
    const { value } = readJson(STATE_FILE)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  }

  reload()

  try {
    const watcher = watch(rulesFile, { persistent: false }, () => {
      const before = new Set(rules.keys())
      if (!reload()) return
      const affected = new Set([...before, ...rules.keys(), ...listeners.keys(), ...defaults.keys()])
      for (const key of affected) notify(key)
    })
    watcher.on('error', (error) => {
      ctx.logger.warn(`tuning-registry: 监听规则文件失败，改动需重启才生效：${String(error)}`)
    })
    ctx.effect(() => () => watcher.close(), 'tuning-registry.watch')
  } catch (error) {
    ctx.logger.warn(`tuning-registry: 无法监听规则文件，改动需重启才生效：${String(error)}`)
  }

  /** 提供给订阅者的服务。 */
  const service = {
    /**
     * 读取某个键的规则副本。
     * @param {string} key - 规则键。
     * @returns {object | undefined} 规则，未配置时为 undefined。
     */
    getRules(key) {
      const value = effectiveRules(key)
      return value === undefined ? undefined : structuredClone(value)
    },

    /** 当前所有已配置的规则键。 */
    keys() {
      return [...new Set([...rules.keys(), ...defaults.keys()])]
    },

    /**
     * 观察任何键的规则变化（setRules / 文件重载 / 内联默认值变化）。
     * @param {(key: string) => void} handler - 收到发生变化的键。
     * @returns {() => void} 取消观察。
     */
    watch(handler) {
      if (typeof handler !== 'function') {
        throw new TypeError('tuning-registry: watch() 的 handler 必须是函数')
      }
      ruleWatchers.add(handler)
      return () => ruleWatchers.delete(handler)
    },

    /**
     * 注册某个键的内联默认规则（旧 preset 行的兼容路径）。
     * 不落盘；rules.json 里存在同名键时以后者为准。
     * @param {string} key - 规则键。
     * @param {object | undefined} value - 规则对象；undefined 表示撤销默认值。
     * @returns {() => void} 撤销注册。
     */
    registerDefaults(key, value) {
      if (typeof key !== 'string' || key.length === 0) {
        throw new TypeError('tuning-registry: registerDefaults() 的 key 必须是非空字符串')
      }
      if (value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value))) {
        throw new TypeError('tuning-registry: registerDefaults() 的规则必须是对象或 undefined')
      }
      const stored = value === undefined ? undefined : structuredClone(value)
      if (stored === undefined) defaults.delete(key)
      else defaults.set(key, stored)
      notify(key)
      return () => {
        if (stored !== undefined && defaults.get(key) === stored) {
          defaults.delete(key)
          notify(key)
        }
      }
    },

    /**
     * 写入某个键的规则：更新内存、落盘、通知订阅者。
     * @param {string} key - 规则键。
     * @param {object} next - 规则对象；传 undefined 表示删除该键。
     * @returns {{persisted: boolean}} 落盘是否成功。
     */
    setRules(key, next) {
      if (typeof key !== 'string' || key.length === 0) {
        throw new TypeError('tuning-registry: setRules() 的 key 必须是非空字符串')
      }
      if (next !== undefined && (next === null || typeof next !== 'object' || Array.isArray(next))) {
        throw new TypeError('tuning-registry: setRules() 的规则必须是对象或 undefined')
      }
      const { value: current } = readJson(rulesFile)
      const base = current !== null && typeof current === 'object' && !Array.isArray(current) ? current : {}
      if (next === undefined) delete base[key]
      else base[key] = next

      let persisted = false
      try {
        writeJsonAtomic(rulesFile, base)
        persisted = true
      } catch (error) {
        // 落盘失败仍保留内存中的新规则：本次运行可用，重启后会回到旧值。
        ctx.logger.warn(`tuning-registry: 规则写盘失败，改动仅本次运行有效：${String(error)}`)
      }

      if (next === undefined) rules.delete(key)
      else rules.set(key, next)
      notify(key)
      return { persisted }
    },

    /**
     * 订阅某个键的规则。注册时立即推送一次当前值。
     * @param {string} key - 规则键。
     * @param {(rules: object | undefined) => void} handler - 收到规则时调用。
     * @returns {() => void} 取消订阅。
     */
    register(key, handler) {
      if (typeof key !== 'string' || key.length === 0) {
        throw new TypeError('tuning-registry: register() 的 key 必须是非空字符串')
      }
      if (typeof handler !== 'function') {
        throw new TypeError('tuning-registry: register() 的 handler 必须是函数')
      }
      let set = listeners.get(key)
      if (set === undefined) {
        set = new Set()
        listeners.set(key, set)
      }
      set.add(handler)
      try {
        handler(rules.get(key))
      } catch (error) {
        ctx.logger.warn(`tuning-registry: 首次推送规则失败：${String(error)}`)
      }
      return () => {
        set.delete(handler)
        if (set.size === 0) listeners.delete(key)
      }
    },

    /**
     * 由预设插件上报「它当前能看到哪些工具」。
     *
     * 必须是**遮蔽前**的全集：否则自己下的 deny 规则会让被隐藏的工具看起来像失效了。
     *
     * @param {string} key - 规则键。
     * @param {() => string[]} provider - 返回工具名数组的回调。
     * @returns {() => void} 取消上报。
     */
    declareInventory(key, provider) {
      if (typeof key !== 'string' || key.length === 0) {
        throw new TypeError('tuning-registry: declareInventory() 的 key 必须是非空字符串')
      }
      if (typeof provider !== 'function') {
        throw new TypeError('tuning-registry: declareInventory() 的 provider 必须是函数')
      }
      inventories.set(key, provider)
      return () => {
        if (inventories.get(key) === provider) inventories.delete(key)
      }
    },

    /**
     * 取某个键的工具清单，按归属分组，并标出相对基线的新增与失效。
     *
     * @param {string} key - 规则键。
     * @returns {object} 报表对象。
     */
    async listPresetTools(key) {
      const provider = providerFor(key)
      if (provider === undefined) {
        return { key, available: false, reason: '该预设尚未上报工具清单（需要一个活跃会话来读取）' }
      }
      let raw
      try {
        // provider 可以返回 Promise：每次请求都现采一次，而不是读会话创建时的快照。
        raw = await provider()
      } catch (error) {
        return { key, available: false, reason: `读取清单失败：${String(error)}` }
      }
      if (raw === undefined || raw === null) {
        return { key, available: false, reason: '读不到该预设的工具清单（预设不存在，或它的作用域不可用）' }
      }
      // 兼容两种形状：数组（只有工具）或 { tools, skills }
      const current = Array.isArray(raw) ? raw : raw?.tools ?? []
      const skillList = Array.isArray(raw) ? [] : raw?.skills ?? []

      // 归属表：手写覆盖 + 生成表。有归不了类的工具时先补扫一次（装新插件就会出现）。
      let owners = loadOwners()
      let exact = buildExact(owners)
      const countUnclassified = () =>
        current.filter((name) => classify(name, owners, exact).id === UNCLASSIFIED.id).length
      if (countUnclassified() > 0 && (await rescanOwners())) {
        owners = loadOwners()
        exact = buildExact(owners)
      }

      const currentSet = new Set(current)

      const state = loadState()
      const entry = state[key]
      const baseline = Array.isArray(entry?.tools) ? entry.tools : null
      const baselineSet = new Set(baseline ?? [])

      // ── 启用状态这一维 ────────────────────────────────────────────────────
      // provider 给的 `enabled` 是「现在实际开着哪些」，`approved` 是「人手动
      // 认可哪些」。两边都有数据才谈得上对比：缺一边就整维返回 null，让界面
      // 不显示它，而不是显示一堆假的「非手动」。
      const enabledList = Array.isArray(raw?.enabled) ? raw.enabled : null
      const enabledSet = new Set(enabledList ?? [])
      const approvedBaseline = Array.isArray(entry?.approved) ? entry.approved : null
      const approvedSet = new Set(approvedBaseline ?? [])

      const added = baseline === null ? [] : current.filter((toolName) => !baselineSet.has(toolName))
      const missing = baseline === null ? [] : [...baselineSet].filter((toolName) => !currentSet.has(toolName))

      const buckets = new Map()
      for (const toolName of [...current].sort()) {
        const group = classify(toolName, owners, exact)
        if (!buckets.has(group.id)) buckets.set(group.id, { ...group, tools: [] })
        const isEnabled = enabledList === null ? undefined : enabledSet.has(toolName)
        buckets.get(group.id).tools.push({
          name: toolName,
          added: added.includes(toolName),
          // 开着 / 关着。undefined = 这一维没有数据。
          enabled: isEnabled,
          // 只有「开着、但没有被手动认可」才值得标出来——那是 Agent 自己开的。
          unapproved: isEnabled === true && approvedBaseline !== null && !approvedSet.has(toolName),
        })
      }

      const groups = [...buckets.values()].sort((a, b) => {
        if (a.id === UNCLASSIFIED.id) return 1
        if (b.id === UNCLASSIFIED.id) return -1
        return b.tools.length - a.tools.length
      })

      // 技能：归属优先级 = 包名（从路径反推）> providerName。
      const skillBuckets = new Map()
      for (const skill of [...skillList].sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
        const ownerId = String(skill.packageName ?? skill.provider ?? 'unknown')
        if (!skillBuckets.has(ownerId)) {
          skillBuckets.set(ownerId, { id: ownerId, label: ownerId, skills: [] })
        }
        skillBuckets.get(ownerId).skills.push({
          name: skill.name,
          description: skill.description ?? '',
          source: skill.source ?? 'unknown',
          modelInvocable: skill.modelInvocable !== false,
        })
      }

      const skillBaseline = Array.isArray(entry?.skills) ? entry.skills : null
      const skillBaselineSet = new Set(skillBaseline ?? [])
      const currentSkillNames = skillList.map((skill) => skill.name)
      const addedSkills =
        skillBaseline === null ? [] : currentSkillNames.filter((name) => !skillBaselineSet.has(name))
      const missingSkills =
        skillBaseline === null
          ? []
          : [...skillBaselineSet].filter((name) => !currentSkillNames.includes(name)).sort()

      return {
        key,
        available: true,
        total: current.length,
        groups,
        added: added.sort(),
        missing: missing
          .sort()
          .map((toolName) => ({ name: toolName, ...classify(toolName, owners, exact) })),
        skillTotal: skillList.length,
        skillGroups: [...skillBuckets.values()],
        addedSkills,
        missingSkills,
        // 展示顺序（纯 UI 偏好）：{ core: [...], mcp: [...], skills: [...] }
        // ── 手动认可这一维 ────────────────────────────────────────────────
        // 缺一边数据就整维为 null，界面据此不画这一维。
        approved: approvedBaseline,
        // 开着、但没有任何人手动认可过 → 是 Agent 自己开的
        unapprovedEnabled:
          enabledList === null || approvedBaseline === null
            ? null
            : enabledList.filter((name) => !approvedSet.has(name)).sort(),
        // 手动认可过、但现在关着 → 偏离了人的意志（谁关的这里分不出来，但能看到）
        approvedButDisabled:
          enabledList === null || approvedBaseline === null
            ? null
            : [...approvedSet].filter((name) => !enabledSet.has(name)).sort(),
        order: entry?.order ?? {},
        baselineAt: typeof entry?.updatedAt === 'string' ? entry.updatedAt : null,
        generatedAt: new Date().toISOString(),
      }
    },

    /**
     * 保存某一分段的展示顺序。属于 UI 偏好，不改基线时间戳。
     * @param {string} key - 规则键。
     * @param {'core'|'mcp'|'skills'} scope - 哪个分段。
     * @param {string[]} ids - 组 id 顺序。
     * @returns {{order: object}} 保存后的完整排序表。
     */
    setOrder(key, scope, ids) {
      if (typeof key !== 'string' || key.length === 0) {
        throw new TypeError('tuning-registry: setOrder() 的 key 必须是非空字符串')
      }
      if (scope !== 'core' && scope !== 'mcp' && scope !== 'skills') {
        throw new TypeError('tuning-registry: setOrder() 的 scope 必须是 core / mcp / skills')
      }
      if (!Array.isArray(ids) || ids.some((item) => typeof item !== 'string')) {
        throw new TypeError('tuning-registry: setOrder() 的 ids 必须是字符串数组')
      }
      const state = loadState()
      const previous = state[key] ?? {}
      state[key] = {
        ...previous,
        order: { ...(previous.order ?? {}), [scope]: [...new Set(ids)] },
      }
      writeJsonAtomic(STATE_FILE, state)
      return { order: state[key].order }
    },

    /**
     * 把当前清单记为基线（清掉所有新增/失效标记），工具、技能、手动启用一起记。
     *
     * `enabled` 来自预设插件的上报——它算得出「现在实际开着哪些工具」，
     * 基线侧只存结果、不重算规则。老版本上报没有这个字段时不动 approved。
     */
    async acknowledge(key) {
      const provider = providerFor(key)
      if (provider === undefined) throw new Error(`tuning-registry: "${key}" 尚未上报清单`)
      const raw = await provider()
      if (raw === undefined || raw === null) throw new Error(`tuning-registry: 读不到 "${key}" 的工具清单`)
      const tools = Array.isArray(raw) ? raw : raw?.tools ?? []
      const skills = Array.isArray(raw) ? [] : (raw?.skills ?? []).map((skill) => skill.name)
      const enabled = Array.isArray(raw?.enabled) ? raw.enabled : undefined
      return service.setBaseline(key, tools, skills, enabled)
    },

    /**
     * 直接指定基线。界面里"删除某个失效工具"就是把它从基线里去掉；
     * 只传工具时不改动已记录的技能基线。
     *
     * `approved` 是第二份基线：**手动认可的启用集合**。它和 `tools` 回答的
     * 不是同一个问题——`tools` 记「有哪些工具存在」，`approved` 记「哪些工具
     * 应该开着」。分开存的原因：工具的存在性由环境决定（装了什么插件、MCP
     * 连没连上），启用状态由人的意志决定，两者的变化节奏完全不同。
     *
     * 传 `undefined` 表示不动这份数据——`setBaseline` 的另一个调用方（界面
     * 删失效工具）就不该顺手改写它。
     *
     * @param {string} key - 规则键。
     * @param {string[]} names - 新的工具基线。
     * @param {string[]} [skills] - 新的技能基线；省略则保留原值。
     * @param {string[]} [approved] - 新的手动启用基线；省略则保留原值。
     * @returns {{count: number, skillCount: number, approvedCount: number}} 写入后的长度。
     */
    setBaseline(key, names, skills, approved) {
      if (typeof key !== 'string' || key.length === 0) {
        throw new TypeError('tuning-registry: setBaseline() 的 key 必须是非空字符串')
      }
      if (!Array.isArray(names) || names.some((item) => typeof item !== 'string')) {
        throw new TypeError('tuning-registry: setBaseline() 的 names 必须是字符串数组')
      }
      if (approved !== undefined && (!Array.isArray(approved) || approved.some((item) => typeof item !== 'string'))) {
        throw new TypeError('tuning-registry: setBaseline() 的 approved 必须是字符串数组')
      }
      const state = loadState()
      const previous = state[key] ?? {}
      state[key] = {
        ...previous,
        updatedAt: new Date().toISOString(),
        tools: [...new Set(names)].sort(),
        ...(skills === undefined ? {} : { skills: [...new Set(skills)].sort() }),
        ...(approved === undefined ? {} : { approved: [...new Set(approved)].sort() }),
      }
      writeJsonAtomic(STATE_FILE, state)
      return {
        count: state[key].tools.length,
        skillCount: state[key].skills?.length ?? 0,
        approvedCount: state[key].approved?.length ?? 0,
      }
    },

    /**
     * 手动认可 / 取消认可某个工具的启用状态。**只由界面调用**。
     *
     * 为什么单开一个方法而不是复用 setBaseline：这是增量操作。界面上点开一个
     * 工具，只是多认可了一个，不该顺带把整份存在性基线重刷一遍（那会清掉
     * 别处还没处理的 [新增] / [失效] 标记）。
     *
     * Agent 的 `tools_set` 走 `setRules`，永远不碰这里——所以它开的工具会一直
     * 挂在「非手动启用」里，直到人在界面上点一次。
     *
     * **首次调用的初始化**：`approved` 还不存在时，先把「当前实际开着的全部」
     * 视为已认可，再应用本次变更。不这样做的话，升级后第一次点开关会把另外
     * 一百多个开着的工具一次性标成「Agent 开」——全是假阳性，这一维就废了。
     *
     * 取的是**改动之后**的启用集（界面是先 setRules 再调这里），所以「关掉某
     * 个工具」时它本来就不在集合里，随后的 delete 是空操作，结果正确。
     *
     * @param {string} key - 规则键。
     * @param {string} toolName - 工具名。
     * @param {boolean} approved - true 认可，false 撤销认可。
     * @returns {Promise<{approved: string[]}>} 写入后的集合。
     */
    async approve(key, toolName, approved) {
      if (typeof key !== 'string' || key.length === 0) {
        throw new TypeError('tuning-registry: approve() 的 key 必须是非空字符串')
      }
      if (typeof toolName !== 'string' || toolName.length === 0) {
        throw new TypeError('tuning-registry: approve() 的 toolName 必须是非空字符串')
      }
      const state = loadState()
      const previous = state[key] ?? {}
      let set
      if (Array.isArray(previous.approved)) {
        set = new Set(previous.approved)
      } else {
        set = new Set()
        const provider = providerFor(key)
        if (provider !== undefined) {
          try {
            const raw = await provider()
            if (Array.isArray(raw?.enabled)) for (const name of raw.enabled) set.add(name)
          } catch {
            // 读不到就按空集起步：宁可漏标，也不要凭空发明认可记录。
          }
        }
      }
      if (approved === false) set.delete(toolName)
      else set.add(toolName)
      state[key] = { ...previous, approved: [...set].sort() }
      writeJsonAtomic(STATE_FILE, state)
      return { approved: state[key].approved }
    },
  }

  ctx.provide('tuningRegistry', service)
  ctx.logger.info(
    `tuning-registry: 服务已提供（规则 ${rulesFile}，归属 ${OWNERS_FILE}，基线 ${STATE_FILE}）`,
  )

  // ── Host 平面的运行期：按 agent 的 preset id 统一施加调优 ────────────────
  // 不要求在 preset 的 plugins 里挂任何行；系统内置 preset 也一样受管。
  runtime = installTuningRuntime({ ctx, service })

  /** 供界面列出的 preset id 集合（来自 agentPresets 注册表）。 */
  const listPresetIds = async () => {
    try {
      const presets = ctx.get('agentPresets')
      if (presets !== undefined && typeof presets.list === 'function') {
        const rows = await presets.list()
        return rows.map((row) => row.id).filter((id) => typeof id === 'string' && id.length > 0)
      }
    } catch (error) {
      ctx.logger.warn(`dsh-preset-tuning: 读取 preset 列表失败：${String(error)}`)
    }
    return []
  }

  // ── 配置界面的 HTTP 端点 ──────────────────────────────────────────────────
  // 客户端半侧（client.js）需要读服务、写规则、改基线。浏览器摸不到 Host 服务，
  // 所以在这里开一个 fetch 路由把它们接起来。
  //
  // 为什么不用 connection.rpc.handle()：它内部是
  // `owner.effect(() => owner.webServer.register(route))`，而 Loader 行的依赖取自
  // 行选项 entry.options.inject（不是模块导出的 inject）。我们的行拿不到 webServer，
  // 会抛 `cannot get property "webServer" without inject`——试过两次。
  //
  // 而 connection.fetch.register() 只操作服务内部的 fetchRoutes 表，不碰 webServer。
  // 代价是客户端用原生 fetch 而不是 rpc.call，但对一个自用面板完全够。
  //
  // 注意：端点直接用上面这个 service 变量，不走 ctx.tuningRegistry——
  // 自己提供的服务不在自己的 inject 里，取不到。
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: TUNING_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          let body
          try {
            body = await request.json()
          } catch {
            return tuningRespond(failEnvelope('tuning/bad-request', '请求体必须是 JSON'))
          }
          try {
            return tuningRespond(await dispatchTuning(service, body?.endpoint, body?.payload ?? {}, listPresetIds))
          } catch (error) {
            return tuningRespond(failEnvelope('tuning/failed', String(error)))
          }
        },
      }),
    'dsh-preset-tuning.fetch()',
  )

  ctx.logger.info(`dsh-preset-tuning: 端点 ${TUNING_PATH} 已就绪（keys / state / setRules / acknowledge / setBaseline / setOrder）`)
}

/** 配置界面用的路由路径。`/api` 被 Gateway 占作拦截器，但精确 fetch 路由先匹配。 */
const TUNING_PATH = '/api/tuning'

/** 统一的失败信封。 */
function failEnvelope(code, message) {
  return { ok: false, error: { code, message, details: {} } }
}

/** 把业务结果包成 HTTP 响应。 */
function tuningRespond(body) {
  return new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/** 校验并取出请求里的 key。 */
function requireKey(payload) {
  const key = payload?.key
  if (typeof key !== 'string' || key.length === 0) return undefined
  return key
}

/**
 * 分发一个业务端点。原来在 dsh-tuning-ui 里，合并后直接调本地 service。
 * @param {object} registry - 上面 provide 出去的那个 service 对象。
 * @param {string} endpoint - 端点名。
 * @param {object} payload - 请求参数。
 */
async function dispatchTuning(registry, endpoint, payload, listPresetIds) {
  switch (endpoint) {
    case 'keys': {
      // 规则键 + agent preset 注册表里的全部 preset id：系统内置 preset（standard /
      // chat / ptc / minimal / cordis）没有规则也必须出现在界面的选择列表里。
      const presetIds = typeof listPresetIds === 'function' ? await listPresetIds() : []
      return { ok: true, value: { keys: [...new Set([...registry.keys(), ...presetIds])] } }
    }

    case 'state': {
      const key = requireKey(payload)
      if (key === undefined) return failEnvelope('tuning/bad-request', 'key 必须是非空字符串')
      return {
        ok: true,
        value: {
          key,
          rules: registry.getRules(key) ?? null,
          // 现采：每次进页面都重新读取工具与技能，并与基线重新对比
          report: await registry.listPresetTools(key),
        },
      }
    }

    case 'setRules': {
      const key = requireKey(payload)
      if (key === undefined) return failEnvelope('tuning/bad-request', 'key 必须是非空字符串')
      const rules = payload?.rules
      if (rules === null || typeof rules !== 'object' || Array.isArray(rules)) {
        return failEnvelope('tuning/bad-request', 'rules 必须是对象')
      }
      const { persisted } = registry.setRules(key, rules)
      return { ok: true, value: { persisted, rules: registry.getRules(key) ?? null } }
    }

    case 'acknowledge': {
      const key = requireKey(payload)
      if (key === undefined) return failEnvelope('tuning/bad-request', 'key 必须是非空字符串')
      return { ok: true, value: await registry.acknowledge(key) }
    }

    case 'setBaseline': {
      const key = requireKey(payload)
      if (key === undefined) return failEnvelope('tuning/bad-request', 'key 必须是非空字符串')
      return { ok: true, value: registry.setBaseline(key, payload?.names ?? []) }
    }

    // 手动认可 / 撤销认可某个工具。只有界面调它，Agent 的 tools_set 不碰基线。
    case 'approve': {
      const key = requireKey(payload)
      if (key === undefined) return failEnvelope('tuning/bad-request', 'key 必须是非空字符串')
      const toolName = payload?.tool
      if (typeof toolName !== 'string' || toolName.length === 0) {
        return failEnvelope('tuning/bad-request', 'tool 必须是非空字符串')
      }
      return { ok: true, value: await registry.approve(key, toolName, payload?.approved !== false) }
    }

    // 保存某一分段的展示顺序（纯 UI 偏好）
    case 'setOrder': {
      const key = requireKey(payload)
      if (key === undefined) return failEnvelope('tuning/bad-request', 'key 必须是非空字符串')
      return { ok: true, value: registry.setOrder(key, payload?.scope, payload?.ids ?? []) }
    }

    default:
      return failEnvelope('tuning/unknown-endpoint', `未知端点：${endpoint}`)
  }
}

export { apply, inject, name, globToRegExp }
