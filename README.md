# Tide Commander

一个面向 `Claude Code agent team` 的终端原型。它现在默认走 boss 模式：

- `boss`: 单 lead 会话 + Claude Code subagents 自动委派
- `dashboard`: 终端状态板
- `team run`: 非交互编排器，真正把目标拆给多个 agent 后端
- `tmux launch`: 拉起多 pane 的真实 Claude Code 会话团队

## Boss Mode

```bash
npm start
```

或：

```bash
npm run boss -- --goal "分析这个仓库并提出下一步实现方案"
```

如果你想要左边和 boss 对话、右边看 agent team 工作流：

```bash
claude-team --split --goal "分析这个仓库并提出下一步实现方案"
```

这会打开一个 tmux 分屏：

- 左边：真正的 boss Claude 会话
- 右边：基于 Claude Code hooks 的 agent team 监视器

监视器会显示：

- subagent 启停
- Agent/Bash/Read/Edit 等工具活动
- 最近的 delegation 与工具调用事件

如果你想要更接近多列独立 agent 墙的样子，用：

```bash
claude-team -s
```

这会启动真实 tmux wall：

- 左侧 lead / team-lead
- 中间多个独立 worker Claude 会话
- 右侧 reviewer

你也可以带一个初始目标：

```bash
claude-team -s --goal "分析这个仓库并提出下一步实现方案"
```

这会做两件事：

- 在项目下生成 `.claude/agents/*.md` subagents
- 启动一个 `lead` Claude 会话，让它自动按 subagent 描述做委派

如果你想用这套 team 去读别的项目，有两种方式：

```bash
claude-team --goal "分析这个仓库并提出下一步实现方案"
```

这会默认读取你当前所在目录。

或者显式指定目标项目：

```bash
claude-team /absolute/path/to/other-project --goal "分析这个仓库并提出下一步实现方案"
```

也可以直接用底层参数：

```bash
npm run boss -- --target /absolute/path/to/other-project --goal "分析这个仓库并提出下一步实现方案"
```

如果你只想先生成 subagents 和 kickoff prompt：

```bash
npm run boss -- --goal "分析这个仓库并提出下一步实现方案" --prepare-only
```

## 仪表盘

```bash
npm run dashboard
```

这是可视化面板模式，适合调 UI、改配置、看团队拓扑。

## Team Run

```bash
npm run team -- --goal "分析这个仓库并给出下一步实现切片"
```

默认用 `mock` provider 跑一条完整的 `planner -> workers -> reviewer` 链，会把结果写到 `.tide/runs/<timestamp>/`。

如果你要接真实 Claude Code CLI：

```bash
npm run team -- --goal "分析这个仓库并给出下一步实现切片" --provider claude
```

当前 `claude` provider 默认走 `claude -p` 非交互模式，适合做规划、调研、评审这类子任务。建议先用只读型任务验证，再逐步放开写入类任务。

## tmux Real Team

先确保本机有 `tmux`：

```bash
brew install tmux
```

然后启动真实 pane 团队：

```bash
npm run tmux -- --goal "为这个仓库制定下一步实现方案"
```

默认会做这些事：

- 先用 planner 生成 worker assignments
- 在 `.tide/live/<session>/` 里写好 `goal.md`、`plan.json`、`tasks/`、`prompts/`、`reports/`
- 拉起 `lead / researcher / frontend / backend / tooling / reviewer` 六个真实 tmux pane
- 每个 pane 里启动一个 Claude Code 会话，并把对应 prompt 喂进去

注意：

- 第一次在某个工作区启动 Claude pane 时，Claude Code 可能会先显示 workspace trust 提示
- 这是 Claude 自己的安全确认，不是 Tide Commander 卡住
- 确认这个仓库可信后，按提示继续即可

如果你只想创建 session 不立刻 attach：

```bash
npm run tmux -- --goal "为这个仓库制定下一步实现方案" --no-attach
```

给某个 pane 追加派单：

```bash
node src/index.js dispatch --session <session-name> --agent backend --message "继续深入 orchestration runner 的实现方案"
```

## Snapshot

如果你只想看一帧静态仪表盘，用：

```bash
npm run snapshot
```

## 控制

- `q` 退出
- `space` 暂停或继续
- `r` 重置模拟状态
- `l` 重新加载根目录下的 `tide.config.json`

## 配置

所有初始团队、lane、handoff 和任务都在根目录的 `tide.config.json` 里。

你可以改这些字段来自定义：

- `agents`: 团队成员
- `providers`: `mock`、`claude` 等执行后端
- `boss`: boss 模式的 provider、artifact 目录、subagents 目录
- `orchestration`: planner、reviewer、worker 以及 artifact 目录
- `tmux`: 会话前缀、pane 布局、实时会话 artifact 目录
- `handoffs`: agent 之间的交接关系
- `tasks`: 当前任务和所属 owner
- `lanes`: 终端面板里的流程泳道
- `refreshMs`: 刷新频率

## 当前定位

这是一个终端优先的可运行骨架：

- `boss` 模式负责一个主会话加多个 Claude subagents
- `dashboard` 模式负责展示团队状态
- `team run` 模式负责真正把目标分发给 agent 后端
- `tmux` 模式负责启动多 pane 的真实 agent 会话

现在默认推荐你用 `boss` 模式，因为你只需要和一个 `lead` 交互。`tmux` 仍然保留，适合你想看每个 agent 的独立终端时再用。

后续如果你还要更强，可以继续补：

- pane 内状态采集和汇总
- 实时 capture pane 输出
- 自动读取 `reports/` 做 reviewer 二次调度
- `tmux` 之外的 `node-pty` 原生布局渲染
