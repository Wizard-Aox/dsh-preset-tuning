/**
 * 工具归属：把工具名归到「哪个来源（包 / MCP 服务器）」。
 *
 * 这段逻辑原来只存在于 index.js 的 apply() 闭包里，配置界面用它分组。
 * 现在 `preset.js` 也需要它——「来源级三态开关」要在运行期把整组工具
 * 一起隐藏或放出来，就必须知道每个工具属于哪个来源。
 *
 * 归属的优先级：
 *   ① MCP 前缀       mcp__<server>__<tool>  →  mcp:<server>
 *   ② 手写表覆盖     owners.json 里显式列出的工具
 *   ③ 生成表精确命中 静态扫描得出的 工具 → 包
 *   ④ 生成表前缀兜底 `subagent_fork` 归到 `subagent` 所在的包
 *   ⑤ 都落空 → 未归类
 *
 * 每次现读文件，改完立刻生效。文件很小，开销可以忽略。
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 运行时数据目录：`$DSH_HOME/preset-tuning/`。与 index.js 的约定一致。 */
export const DATA_DIR = join(
  (() => {
    const configured = process.env.DSH_HOME
    if (typeof configured === 'string' && configured.trim().length > 0) return configured.trim()
    return join(homedir(), '.dsh')
  })(),
  'preset-tuning',
)

const OWNERS_FILE = join(DATA_DIR, 'owners.json')
const GENERATED_FILE = join(DATA_DIR, 'owners.generated.json')

/** 归属表里没有登记的工具归到这里。 */
export const UNCLASSIFIED = {
  id: 'unclassified',
  label: '未归类',
  description: '归属表里没有登记，仍可配置',
}

/** 读一个 JSON 文件；读不到或解析失败都返回 null，不抛。 */
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 读归属表 + 生成表。
 * @returns {{groups: object[], mcp: object | undefined, generated: Record<string, string>}}
 */
export function loadOwners() {
  const owners = readJson(OWNERS_FILE)
  const generated = readJson(GENERATED_FILE)
  return {
    groups: owners !== null && typeof owners === 'object' && Array.isArray(owners.groups) ? owners.groups : [],
    mcp: owners !== null && typeof owners === 'object' ? owners.mcp : undefined,
    generated:
      generated !== null && typeof generated === 'object' && typeof generated.tools === 'object' && generated.tools !== null
        ? generated.tools
        : {},
  }
}

/**
 * 手写覆盖表：工具名 → 组。
 * @param {object} owners - loadOwners() 的结果。
 * @returns {Map<string, {id: string, label: string, description: string}>}
 */
export function buildExact(owners) {
  const exact = new Map()
  for (const group of owners.groups) {
    for (const toolName of group.tools ?? []) {
      exact.set(toolName, { id: group.id, label: group.label, description: group.description ?? '' })
    }
  }
  return exact
}

/**
 * 把一个工具名归到某个组。
 * @param {string} toolName - 工具名。
 * @param {object} owners - loadOwners() 的结果。
 * @param {Map<string, object>} exact - buildExact() 的结果。
 * @returns {{id: string, label: string, description: string}}
 */
export function classify(toolName, owners, exact) {
  const prefix = owners.mcp?.namePrefix ?? 'mcp__'
  if (typeof prefix === 'string' && toolName.startsWith(prefix)) {
    const rest = toolName.slice(prefix.length)
    const cut = rest.indexOf('__')
    const server = cut > 0 ? rest.slice(0, cut) : rest
    return {
      id: `mcp:${server}`,
      label: server,
      description: '由该 MCP 服务器提供的工具',
    }
  }

  const group = exact.get(toolName)
  if (group !== undefined) return group

  const generated = owners.generated ?? {}
  if (typeof generated[toolName] === 'string') {
    return { id: generated[toolName], label: generated[toolName], description: '' }
  }

  let best
  for (const [known, groupId] of Object.entries(generated)) {
    if (!toolName.startsWith(`${known}_`)) continue
    if (best === undefined || known.length > best.length) best = known
  }
  if (best !== undefined) {
    const groupId = generated[best]
    return { id: groupId, label: groupId, description: '' }
  }

  return UNCLASSIFIED
}

/**
 * 便捷封装：一次调用算出「归属表 + 分类器 + 该工具的来源 id」。
 * 批量场景请自己调 loadOwners/buildExact 复用，避免反复读文件。
 * @param {string} toolName - 工具名。
 * @returns {string} 来源 id。
 */
export function sourceIdOf(toolName) {
  const owners = loadOwners()
  return classify(toolName, owners, buildExact(owners)).id
}
