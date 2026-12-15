# dsh-preset-tuning

按 preset 裁剪「模型在这个会话里能看到什么」：过滤工具、隐藏技能、注入提示词段落，并提供一个 Web 配置界面。

适用于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）。

## 如何安装

```bash
dsh plugin --profile web add dsh-preset-tuning
```

然后重启 `dsh`。

## 它能做什么

```
> 工具过滤 
- tools.deny   匹配到的工具从本会话隐藏（工具 schema 成本归零） 
- tools.allow  只保留匹配到的工具（慎用，会清空其余）           
- tools.except 例外，即使被 deny 匹配也保留                    
- tools.sources 来源级三态：整组启用 / 整组关闭 / 按工具逐个算  
- tools.dryRun 只记日志不生效，用来验证规则                     

> 技能隐藏
- skills.deny  在 agent 作用域注册同名影子，指定技能只对该 preset 的会话不可见
- skills.sources 技能组级三态：整组启用 / 整组隐藏 / 按技能逐个算（组按技能所属包分）

```

被隐藏的工具真的从模型可见的工具清单里消失，不只是提示它别用。

## 配置

**装好即可用，不需要改任何 preset。** 运行期由 profile 平面的 Host 插件按 agent 的
preset id 统一生效：系统内置的 standard / chat / ptc / minimal / cordis 和所有自定义
preset 都会出现在「注入筛选」页面的 preset 选择中。

规则键就是 preset id。规则存于 `$DSH_HOME/preset-tuning/rules.json`，在界面上改动后
立刻生效（连当前会话都不用重启）。

```jsonc
{
  "my-preset": {
    "tools": {
      "deny": ["mcp__notion__notion-calendar-*"],
      "allow": [],
      "except": ["pwsh"],
      "sources": { "mcp:rea": "off" }
    },
    "skills": {
      "deny": ["archify"],
      "sources": { "@tt-a1i/archify-dsh": "off" }
    }
  }
}
```

旧版兼容：已有 preset YAML 里如果还挂着 `dsh-preset-tuning/preset` 行，不会报错——
它退化成兼容壳，仍注册 `config.prompts.sections`；`config.key` + 内联 `tools/skills`
会注册为该 key 的默认规则（`config.key` 需等于 preset id 才能被 Host 运行期命中）。
新配置不需要这一行。

## 配置界面

**插件 → 注入筛选**
可以按来源分组查看工具、逐个开关、整组三态切换。
界面写的也是同一份 `rules.json`，改完不用重启。

## 给 Agent 的两个工具

插件会注册两个工具，让模型自己查、自己开关（v0.6.0 起统一管理工具与技能）：

```
tools_list   { kind?, filter?, group? }  列出工具与技能（含被隐藏的）及启停状态
                                         kind = all（默认）/ tool / skill
tools_set    { kind, name, enabled }     单个条目（工具或技能），仅在所属组为 inherit 时有效
             { kind, group, mode }       整组：all / none / inherit
```

`tools_list` 返回 `{ total, enabled, hidden, groups, manageAvailable }`，
其中 `groups[]` 每项是 `{ kind, id, label, mode, enabled, hidden, items: [{ name, enabled }] }`。

它们注册在 profile 平面（全局工具），因此**和普通工具一样受 deny 管**——想让 Agent 不能改工具，把 `tools_set` 写进 `deny` 就行，不需要第二套权限系统。只留 `tools_list` 就是“只能看不能改”。

`tools_set` 的改动写进 `rules.json`，永久生效且对所有会话可见。

## 工具与技能可用性说明是自动生成的

插件会往系统提示词里插一段常驻概览，覆盖所有工具组与技能组（组名后标出三态模式），明细由模型按需调 `tools_list` 拉取：

```
# 工具与技能可用性

工具（可用 48/333）
- mcp:rea（none）：0/12
- tool-fs（inherit）：5/5
...

技能（可用 3/5）
- @tt-a1i/archify-dsh（none）：0/1
...
```

规则或工具清单一变文本跟着变，所以不会出现“说关了日历、其实早开了”这种假话。

## 归属怎么来的

工具注册表不记录来源，所以归属靠静态扫描已安装的包推导：`mcp__<server>__*` 按前缀归到 `mcp:<server>`，其余按注册它的包名。扫不到的归到「未归类」，仍然可配置。

## 目录结构

```
index.js         Host 服务 tuning-registry + 配置界面的 HTTP 端点
rules.js         纯规则函数：规则归一化、glob、掩码计算
runtime.js       Host 运行期：按 preset id 施加掩码、技能影子、说明段落、管理工具
preset.js        旧版兼容壳：prompt 段落 + 旧内联规则默认值（新配置不需要）
client.js        浏览器侧：插件页里的「注入筛选」标签
owners.js        归属解析（共用于 Host 与 preset 侧）
owners-scan.js   静态扫描已安装的包，推导 工具 → 包 映射
```

## 限制

- **规则是全局的**：`rules.json` 对所有会话生效，Agent 用 `tools_set` 改的东西也一样。
- **归属靠静态扫描**：没有 `lib/` 的包扫包根一层 `.js`，源码里拼出来的工具名可能扫不到，那会落到「未归类」。
- 只支持 `*` 和 `?` 两种通配符。

## License

MIT
