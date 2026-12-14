/**
 * dsh-preset-tuning/preset —— 旧版「preset 内挂载」兼容层
 *
 * 0.5.0 起，工具过滤 / 技能隐藏 / 可用性说明 / tools_list、tools_set 全部由
 * Host 平面按 agent 的 preset id 自动生效（见 runtime.js），**不再需要在每个
 * preset 的 plugins 列表里添加这一行**，系统内置 preset 也自动受管。
 *
 * 这个导出仍然保留，原因只有一个：已有用户的 preset YAML 里可能还引用着
 * `dsh-preset-tuning/preset`。如果直接删掉导出，那个 preset 会因导入失败而整份
 * 作废（DSH 的 preset 是原子的），所以这一层保留为兼容壳：
 *
 *   - config.prompts.sections：仍然注册（提示词段落属于组合，按 preset 作用域生效）
 *   - config.key + config.tools / config.skills：作为「内联默认规则」注册给 Host
 *     服务 tuningRegistry.registerDefaults(key, ...)。规则键需要等于该 preset 的
 *     id 才会被 Host 运行期命中（旧版也建议 key 写 preset 名）。
 *
 * 新用户不需要这一行，也不需要 config：装好 bundle 后直接在「注入筛选」页面
 * 选择任意 preset（包括系统内置 preset）配置即可。
 */

import { asStringArray, DEFAULT_SECTION_ORDER, normalizeTools } from './rules.js'

/** Loader 诊断里显示的插件名。 */
const name = 'dsh-preset-tuning'

/** 依赖的服务：提示词注册表。tuningRegistry 走可选注入。 */
const inject = ['systemPrompt']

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
 * 挂载入口（兼容层）。
 * @param {object} ctx - preset 作用域上下文。
 * @param {unknown} rawConfig - Loader 配置。
 */
function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)

  // ── 提示词段落：仍属于 preset 组合，按 preset 作用域注册 ──────────────────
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

  // ── 旧的内联工具 / 技能规则：转交给 Host 服务作默认值 ─────────────────────
  // 运行期的实际施加由 Host 平面（runtime.js）按 preset id 统一完成。
  // 注意：规则键应等于该 preset 的 id，否则 Host 运行期找不到它。
  const hasInlineRules =
    config.tools.deny.length > 0 ||
    config.tools.allow.length > 0 ||
    config.tools.except.length > 0 ||
    Object.keys(config.tools.sources).length > 0 ||
    config.skills.deny.length > 0

  if (config.key !== undefined) {
    ctx.inject(['tuningRegistry'], (child) => {
      const service = child.tuningRegistry
      if (service === undefined || typeof service.registerDefaults !== 'function') {
        child.logger?.info?.('dsh-preset-tuning/preset: 旧 preset 行仍在；内联规则未注册（Host 服务不支持默认值）')
        return
      }
      child.effect(
        () => service.registerDefaults(config.key, { tools: config.tools, skills: config.skills }),
        'dsh-preset-tuning.legacy-defaults',
      )
      child.logger?.info?.(
        `dsh-preset-tuning/preset: 兼容模式已挂载（key="${config.key}"）。` +
          '运行期调优现在由 Host 平面按 preset id 自动生效，这一行可以移除；' +
          '若要保留内联默认规则，config.key 必须等于该 preset 的 id。',
      )
    })
  } else if (hasInlineRules) {
    ctx.logger.warn(
      'dsh-preset-tuning/preset: 内联 tools/skills 规则缺少 config.key，已忽略。' +
        '请改用「注入筛选」页面配置规则（Host 平面按 preset id 自动生效）。',
    )
  }

  ctx.logger.info(
    `dsh-preset-tuning/preset: 兼容壳已挂载（提示词段落 ${config.prompts.sections.length} 段）`,
  )
}

export { apply, inject, name }
