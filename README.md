# dsh-preset-tuning

* 提供基于单个preset为单位的工具管理UI界面
  * UI入口：插件——注入筛选
* 提供两个Agent使用的skill和tools管理工具


* 改动只影响所选 preset
* 关闭工具的 schema 不进入上下文
* 仅工具或技能从上下文中消失，而提供它们的插件将不受影响

```
profile 平面 · 一行 dsh-preset-tuning
├─ Host    规则 / 清单 / 基线 / 排序 + POST /api/tuning
│   └─ 运行期  监听所有 agent/created，按 preset id 施加掩码 / 技能影子 / 说明段落 / 管理工具
└─ Client  「注入筛选」页面（挂在同一行上）

preset 平面 · 可选（0.5.0 起不再需要）
└─ 旧版 `dsh-preset-tuning/preset` 行退化成兼容壳：prompt 段落 + 旧内联规则默认值
```

## 它能做什么

> 工具过滤

- `tools.deny` 匹配到的工具从本会话隐藏（工具 schema 成本归零）
- `tools.allow` 只保留匹配到的工具（慎用，会清空其余）
- `tools.except` 例外，即使被 deny 匹配也保留
- `tools.sources` 来源级三态：整组启用 / 整组关闭 / 按工具逐个算
- `tools.dryRun` 只记日志不生效，用来验证规则

> 技能隐藏

- `skills.deny` 在 agent 作用域注册同名影子，指定技能只对该 preset 的会话不可见
- `skills.sources` 技能组级三态：整组启用 / 整组隐藏 / 按技能逐个算

被隐藏的工具真的从模型可见的工具清单里消失，不只是提示它别用。

## 目录结构

```
dsh-preset-tuning/
├─ packages/
│   └─ preset-tuning/          一个包，三个面
│       ├─ runtime.js          Host 运行期：按 preset id 施加掩码、技能影子、说明、管理工具
│       ├─ rules.js            纯规则函数：归一化、glob、掩码计算
│       ├─ preset.js           旧版兼容壳（prompt 段落 + 旧内联规则默认值）
│       ├─ index.js            profile 平面：Host 服务 + POST /api/tuning
│       ├─ client.js           浏览器半侧：插件 → 注入筛选
│       ├─ owners.js           归属逻辑（界面分组与运行期掩码共用）
│       ├─ owners-scan.js      静态扫描安装目录，推导「工具 → 归属组」
│       └─ ARCHITECTURE.md     内部设计细则
└─ tools/gen-owners.mjs        离线重建归属表
```

## 安装

**第一步：装上包**（profile 平面）

```bash
dsh plugin --profile web add dsh-preset-tuning
```

开发时也可以直接指向本地源码：

```bash
pnpm add file:<本仓库>/packages/preset-tuning
```

包里声明了 `dsh.bundle.patch`，profile 会据此挂一行；同一行的 `name` 恰好是裸包名，
浏览器半侧（`dsh.client`）也挂在它上面，所以插件页只有一张卡。

```
tuning-registry   → dsh-preset-tuning（Host 服务 + 端点 + 页面）
```

**第二步：重启 DSH，打开 插件 → 注入筛选**。

0.5.0 起不需要在 preset 里加任何行：profile 平面的 Host 插件监听所有
`agent/created`，用 `agentPresets.composedPreset(agent.ctx)` 读出 preset id，
规则键即 preset id，所以系统内置 preset（standard / chat / ptc / minimal / cordis）
和自定义 preset 都自动受管。

旧版本装过 `dsh-preset-tuning/preset` 行的配置仍然兼容（退化成兼容壳）；新用户不用加。

## 配置

运行期数据都在 `$DSH_HOME/preset-tuning/`（`$DSH_HOME` 缺省是 `~/.dsh`）。
刻意不放进 `node_modules`——那里升级会被覆盖；也不摊在 home 根目录，避免和别的插件挤在一起。

| 文件 | 谁写 | 用途 |
|---|---|---|
| `rules.json` | 人 / 页面 | 规则：哪些工具禁用、哪些技能隐藏 |
| `owners.json` | 人 | 归属的**手工覆盖**，通常为空 |
| `owners.generated.json` | 程序 | 扫描产物，**不要手改** |
| `state.json` | 程序 | 基线（上次看到的清单）+ 各分段的展示顺序 |

规则形状：

```jsonc
{
  "my-preset": {
    "tools": {
      "deny": ["mcp__notion__notion-calendar-*"],  // glob，命中即隐藏
      "allow": [],                                  // 白名单，优先于 deny
      "except": []                                  // deny 里的例外
    },
    "skills": {
      "deny": ["archify"],                          // 按名字隐藏技能
      "sources": { "@tt-a1i/archify-dsh": "off" }   // 组级三态（键是技能所属包/provider）
    }
  }
}
```

**改 `rules.json` 是热生效的**：服务监听文件 → 通知预设插件 → 撤销旧掩码、重新施加。
连当前会话都立刻变化，不需要重启或新建会话。

## 机制

### 工具：`restrict()`

在 `agent/created` 里对 `agent.ctx.tools.restrict({ deny })` 施加掩码：

```js
agent.ctx.tools.restrict({ deny: [...], allow: [...], except: [...] })
```

掩码对**继承层**的工具生效——agent 作用域的限制覆盖全局层与 preset 作用域，
所以能隐藏 profile 平面注册的工具和 preset 里的工具（含全部 MCP 工具）。
被隐藏的工具 schema 完全退出上下文。

### 管理工具：`tools_list` / `tools_set`

插件注册两个工具，让 Agent 自己查、自己开关（v0.4.0 起；v0.6.0 起统一管理工具与技能）：

```
tools_list   { kind?, filter?, group? }  列出工具与技能（含被隐藏的）及启停状态
                                         kind = all（默认）/ tool / skill
tools_set    { kind, name, enabled }     单个条目（工具或技能），仅在所属组为 inherit 时有效
             { kind, group, mode }       整组：all / none / inherit
```

`tools_list` 返回 `{ total, enabled, hidden, groups, manageAvailable }`，
其中 `groups[]` 每项是 `{ kind, id, label, mode, enabled, hidden, items: [{ name, enabled }] }`。

三个要点：

**注册在 profile 平面（全局工具）**，所以它们和普通工具一样受 `restrict()` 管。想让
Agent 不能改工具，把 `tools_set` 写进 `tools.deny` 就行——不需要另一套权限
系统。只留 `tools_list` = 只能看不能改；两个都 deny = 完全碰不到。

**改动是永久的**：`tools_set` 走 `tuningRegistry.setRules`，写进 `rules.json`，
对所有会话生效。这是「永久」语义的必然后果，不是副作用。

**允许自残**：Agent 可以把 `tools_set` 自己关掉，那样它只能等人手动救。
这是刻意的自由，不是遗漏。

整组与单选互斥：来源/技能组处于 `all` / `none` 时，`tools_set` 拒绝单独开关它的
某个条目，并要求先切回 `inherit`。否则「整组关掉但留这一个」的语义会变得
无法预测。

### 工具与技能可用性说明是自动生成的

`preset-tuning:notice` 段落不再手写。插件常驻的是**所有工具组与技能组的组级启用概览**，
具体到单个条目的明细由模型按需调 `tools_list` 拉取：

```
# 工具与技能可用性

工具（可用 48/333）
- mcp:rea（none）：0/12
- tool-fs（inherit）：5/5
...

技能（可用 3/5）
- @tt-a1i/archify-dsh（none）：0/1
- office（inherit）：1/1
...
```

两个刻意的取舍：

- **一定带分母**。只报「N 个未启用」会让人以为丢了 N 个能力，而一整套 rea
  就能占掉两百多——有分母才看得出那只是「主动收起了大部分」。
- **覆盖所有组，不只列被删减的组**，并在每个组名后标出三态模式
  （`all` / `none` / `inherit`），避免 `0/12` 分不清是整组关闭还是逐个关掉。

规则或工具清单一变文本跟着变，所以不会说假话；没有可列出的组时返回空串。

组合里如果还手写着同名段落，**同层重复名字会让 section 注册抛错**，必须删掉。

### 技能：没有 `restrict()`，用"影子"

技能注册表（`dsh-skill`）**没有**工具那样的排除接口，`SkillViewOptions` 只有
`scope` / `cwd` / `signal`。但它和工具注册表同一形状：**按作用域分层，更近的层遮蔽
更远的同名技能**。

所以在 agent 作用域注册一个同名"影子"：

```js
ctx.skills.register({
  name: 'archify',
  description: '（本 preset 中已隐藏）',
  content: '…',
  source: 'runtime',
  invocation: { modelInvocable: false, userInvocable: false },
})
```

真身在远层被遮蔽，影子因不可调用而退出目录——净效果是**只对本 preset 不可见，
插件照常运行**。已实测：提供方 Loader 行仍 `active`，而模型技能目录里该名字消失。

### 基线有两份，回答的不是同一个问题

`state.json` 每个键下面存两维：

```
tools      哪些工具**存在**            ← 环境决定（装了哪些插件、MCP 连没连上）
approved   哪些工具**被人认可开着**     ← 人的意志决定
```

分开存的原因：两者变化节奏完全不同，混成一份就分不清「工具没了」和「我不想
开它」。对比出来的东西也不一样：

```
新增 / 失效              tools 维：当前存在 ↔ 基线存在
Agent 开 / 本该开却关     approved 维：当前开着 ↔ 手动认可
```

写入口只有两个：`acknowledge`（全量认可）和界面上的单个开关。

**Agent 的 `tools_set` 永远不碰基线**——它只改规则，所以它开的工具会一直挂
着「Agent 开」的标记，直到人在界面上点一次。这就是「手动」二字的物理含义。

### 归属：静态扫描

工具注册表只存 `名字 → 定义`，不记录来源；生成的 api-catalog 也只覆盖 Service/Event。
所以"这个工具是哪个插件注册的"只能靠**扫描安装目录**。

`owners-scan.js` 认五种注册写法，但按包的形态分两档置信度：

```
有 lib/ 的包（官方 / 规范包）
├─ 扫整个 lib/，五种写法全用
└─ 必须扫全，不能只读入口——plugin_manager 定义在 lib/types/tools.js

没有 lib/ 的包（第三方小包）
├─ 扫包根这一层的全部 .js，不能只认 index.js / client.js
└─ 只用高置信度规则：名字紧跟 parameters:、或 defineTool({ name })
```

两档的原因：包根混着实现代码和注释，宽规则会把普通字符串当成工具名。实测
`real.provider ?? 'unknown'` 被捞成工具 `unknown`；更糟的是**误报里的真名会抢走
它原本的归属**——`exit_plan_mode` 一度从 `plan-mode` 被划到本插件。

**误判不是无害的**：扫描结果虽然只对实时存在的工具生效，但归属会被后扫到的包
覆盖。所以宁可漏成「未归类」，也不要用宽规则去猜。

注册根还要递归进 `<pkg>/node_modules/@deepseek-ai`——DSH 的依赖是嵌套安装的，
绝大多数插件在那个位置。

### 自愈

打开页面时如果发现归不了类的工具（装了新插件就会出现），服务会自动补扫一次并刷新
`owners.generated.json`，60 秒冷却。没有缺口就不扫。

## 限制

- **规则是全局的**。`rules.json` 对全部会话生效，Agent 用 `tools_set` 改的东西也一样。
- **`skill` 装载器工具不能关**。关掉它会让**整个技能目录**不再发布——想禁用某个技能，
  用技能区的开关，不要动这个工具。
- **零工具的组件不显示**。页面列的是工具，不是 Loader 行；只挂服务的插件不会出现。
- **项目内技能没有包名**（路径里没有 `node_modules`），会落到 `filesystem` 组。
- **清单**优先从该 preset 的活跃会话读取；没有活跃会话时借 preset 注册表的一代
  作用域读取（系统 preset 也能看），但按需加载到会话里的 MCP 工具只会出现在
  加载它的那个会话的清单里。
- **扫描认不出动态拼出来的工具名**，这类会留在「未归类」，但依然可配置。

## 开发

重建归属表（平时不需要，页面会自愈）：

```bash
node tools/gen-owners.mjs [<node_modules 根>]
```

改客户端 `client.js` 后：升 `packages/preset-tuning/package.json` 的版本号 →
在插件页禁用/启用 `dsh-preset-tuning` → 刷新页面。

改 Host 侧代码（`index.js` / `preset.js` / `owners.js` / `owners-scan.js` 等）：
**必须重启 DSH**，禁用/启用不够（ESM 模块缓存）。

## 仓库里的 market/index.json

它不是 npm 发布所需的产物，而是给 **DSH 内置市场的索引源**用的：用户在
「设置 → 插件 → 发现 → 添加索引源」里贴一个 JSON URL，就能浏览和安装里面的插件。

只有想让别人通过这个途径找到你时才需要维护它——正常发 npm 加 GitHub topic 就够了。

维护顺序：改 `version` 与 `publishTimestamp`（Unix 秒，不是毫秒）→ 用
`@deepseek-ai/dsh-plugin-market-index` 的 `parseMarketIndex` 校验 → 托管到一个 https 地址。

校验：

```bash
node --input-type=module -e "import {readFileSync} from 'node:fs'; import {parseMarketIndex} from '@deepseek-ai/dsh-plugin-market-index'; console.log(parseMarketIndex(JSON.parse(readFileSync('market/index.json','utf8')), 'https://x/index.json').plugins.length)"
```
