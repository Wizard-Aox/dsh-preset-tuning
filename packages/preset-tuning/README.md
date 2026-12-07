# dsh-preset-tuning

按 preset 裁剪「模型在这个会话里能看到什么」：过滤工具、隐藏技能、注入提示词段落，并提供一个 Web 配置界面。

适用于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）。

## 装

```bash
dsh plugin --profile web add dsh-preset-tuning
```

然后重启 `dsh`。

## 它做什么

```
┌─ 工具过滤 ────────────────────────────────────────────────────┐
│ tools.deny   匹配到的工具从本会话隐藏（工具 schema 成本归零）  │
│ tools.allow  只保留匹配到的工具（慎用，会清空其余）            │
│ tools.except 例外，即使被 deny 匹配也保留                      │
│ tools.sources 来源级三态：整组启用 / 整组关闭 / 按工具逐个算   │
│ tools.dryRun 只记日志不生效，用来验证规则                      │
└───────────────────────────────────────────────────────────────┘
┌─ 技能隐藏 ────────────────────────────────────────────────────┐
│ skills.deny  在 preset 层注册同名影子，指定技能对本 preset 不可见 │
└───────────────────────────────────────────────────────────────┘
```

被隐藏的工具真的从模型可见的工具清单里消失，不只是提示它别用。

## 配置

在 preset 里挂一行：

```yaml
- id: preset-tuning
  name: 'dsh-preset-tuning/preset'
  config:
    key: my-preset
    tools:
      deny:
        - 'mcp__notion__notion-calendar-*'
      except:
        - 'pwsh'
      sources:
        'mcp:rea': 'off'
```

规则有两个来源，后者优先：

```
1. 上面的内联 config.tools        写在 preset 里，会话创建时定
2. $DSH_HOME/preset-tuning/rules.json   运行时状态，改了立刻生效
```

`key` 是订阅名。文件里没有这个键时回退到内联值。

## 配置界面

装好之后在 **设置 → 注入筛选** 里，可以按来源分组查看工具、逐个开关、整组三态切换。界面写的也是同一份 `rules.json`，改完不用重启。

## 给 Agent 的两个工具

插件会注册两个工具，让模型自己查、自己开关：

```
tools_list   { filter?, source? }     列出全部工具（含被隐藏的）及启停状态
tools_set    { tool, enabled }        单个工具，仅在来源为「单选」时有效
             { source, mode }         整组：all / none / inherit
```

它们注册在 preset 作用域，因此**和普通工具一样受 deny 管**——想让 Agent 不能改工具，把 `tools_set` 写进 `deny` 就行，不需要第二套权限系统。只留 `tools_list` 就是“只能看不能改”。

`tools_set` 的改动写进 `rules.json`，永久生效且对所有会话可见。

## 工具可用性说明是自动生成的

插件会往系统提示词里插一段，按实际隐藏情况生成：

```
# 工具可用性说明

可用工具（102/398）
已删减：notion 55/77、rea 0/274；其余 23 组未改动
```

规则一变文本跟着变，所以不会出现“说关了日历、其实早开了”这种假话。没有删减时整段消失。

## 归属怎么来的

工具注册表不记录来源，所以归属靠静态扫描已安装的包推导：`mcp__<server>__*` 按前缀归到 `mcp:<server>`，其余按注册它的包名。扫不到的归到「未归类」，仍然可配置。

## 目录结构

```
index.js         Host 服务 tuning-registry + 配置界面的 HTTP 端点
preset.js        preset 侧：施加掩码、注册管理工具、生成说明段落
client.js        浏览器侧：设置里的「注入筛选」页
owners.js        归属解析（共用于 Host 与 preset 侧）
owners-scan.js   静态扫描已安装的包，推导 工具 → 包 映射
```

## 限制

- **规则是全局的**：`rules.json` 对所有会话生效，Agent 用 `tools_set` 改的东西也一样。
- **归属靠静态扫描**：没有 `lib/` 的包扫包根一层 `.js`，源码里拼出来的工具名可能扫不到，那会落到「未归类」。
- 只支持 `*` 和 `?` 两种通配符。

## License

MIT
