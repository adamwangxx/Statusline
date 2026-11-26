# AGENTS.md

本工作区存放 Antigravity CLI（`agy`）的个人定制，单仓多包、无根级构建，各包相互独立。修改某个包时只遵循该包小节的规范。

| 包 | 作用 | 验证命令 |
| --- | --- | --- |
| `statusline/` | Antigravity CLI 状态栏（`statusLine` 命令），双行替换原生底栏，对齐 pi-zxy-ui footer | `npm test` + 类型检查 |

通用约束（各包均适用）：

- 零依赖：只用 Node 标准库，不新增运行时或开发依赖；Node ≥ 24 直接以 type stripping 运行 `.ts`（入口判断 `import.meta.main` 需要 24）。
- 验证方式只有 `node --test` 与下面的类型检查，无 lint、无打包器、无测试框架。非平凡逻辑（分支、循环、解析）须留下逻辑回退时会失败的测试。
- 类型检查不在包内配置 tsconfig，借用本机已有的 tsc 与 `@types/node`（在包目录执行）：

  ```bash
  ~/code/agents/pi/pi-zxy-ui/node_modules/.bin/tsc --noEmit --strict --skipLibCheck --target ES2023 --lib ES2023 \
    --module NodeNext --moduleResolution NodeNext --allowImportingTsExtensions \
    --typeRoots ~/.nvm/versions/node/v24.16.0/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@types \
    --types node *.ts
  ```

- TypeScript 风格：tab 缩进；ES modules 且 import 显式带 `.ts` 扩展名；注释解释「为什么」（约束、所镜像的 `agy` 内部行为），而非「是什么」。README 与文件头注释须与行为同步更新。
- 非 ASCII 的控制性字符（Nerd Font PUA 字形、正则里的 Unicode 范围）一律写成 `\uXXXX` 转义。编辑工具写入时会把 `\uXXXX` 还原成字面字符，改动这类行用脚本写入，并检查没有字面 PUA / CJK 残留。
- `agy` 内部行为（payload 字段、runner 契约、底栏渲染方式）以本机安装版本的二进制为准：`~/.local/bin/agy`，通过 Go 类型表（`types.StatusLineData`、`types.StatusLineConfig`）与 `store.BuildStatusLineData` / `store.(*StatusLineRunner).run` / `model.StatusLineModel.RenderCustom` 核对。

---

# statusline

Antigravity CLI 的 `statusLine` 命令（入口 `statusline/statusline.ts`），双行替换默认底栏（`stack_with_default: false`），复刻 pi-zxy-ui Starship footer（`~/code/agents/pi/pi-zxy-ui/src/footer`）与 `claude/statusline` 的段外观和窄屏取舍：第 1 行左 cwd、git、项目运行时，右上下文条；第 2 行左模型与 effort、vim、权限模式、sandbox、活跃 subagents / 后台任务，右累计 output、最新请求缓存命中率、当前模型剩余配额。基于 `agy 1.5.17` 验证。

## Commands

```bash
cd statusline
npm test   # node --test：单元检查 + 在临时 git 仓库里端到端运行脚本
```

## 关键约束

- **执行契约**（`agy 1.5.17`）：每次 store 更新时经 `sh -c` 触发（节流 300 ms、超时 5 s），stdin 是 `StatusLineData` JSON，环境变量为继承的 `syscall.Environ()`（**不注入 `COLUMNS`**，终端宽度由 JSON 的 `terminal_width` 传入）。stdout 仅去尾部 `\n` 后按 `\n` 切行；**非 0 退出码不更新输出且计入连续失败次数（连续 30 次自动禁用状态栏）**，所以运行期错误由 `main().catch` 以 exit 0 + `statusline error: …` 显示在状态栏上，不得改成非 0 退出。
- **双行与边距**：`RenderCustom` 原样输出各行（不加 dim、不裁剪空白、不加左右边距、不截断），而原生 `RenderBuiltIn` 左右各留 1 格（`width - 2`）。脚本按 `innerWidth = rawWidth - 2` 排版，每行左侧补 1 个空格，并对最终仍超宽的末段按 cell 截断成 `…`，避免在窄终端折行。
- **颜色**：16 色 SGR，前景色以 SGR 39 收尾（不用 SGR 0），与 `claude/statusline` 保持一致，在浅/深终端主题下自动适配。
- **与 Pi / Claude 共用规范**：第 1 行段外观、截断（`…`）、窄屏取舍顺序、git 规则以 `~/code/agents/pi/pi-zxy-ui/STYLE.md` §3.11 为准。调整任一 `priority` 时同步 `renderLines` 里的顺序注释、README Features 与测试里的 shed 断言。
- **context 与 cache 语义**（`agy 1.5.17` `BuildStatusLineData`）：`context_window.total_input_tokens` 为当前上下文大小（`LastModelUsage.TotalContextTokens`，无则回退末步输入）；`context_window.total_output_tokens` 为会话累计输出；`current_usage.input_tokens` **不含** `cache_read_input_tokens`（与 Anthropic / Pi 语义一致），命中率为 `cacheRead / (input + cacheCreate + cacheRead)`。会话首次缓存读取前隐藏命中率，已读过缓存的 `conversation_id` 持久化到 `$TMPDIR/agy-statusline/cache-seen.json`（上限 32 条），使会话中真正的 0% miss 能显示为 `0.0%`。
- **quota 匹配**：`quota` 是按 bucket ID 索引的 map（如 `gemini-5h`、`gemini-weekly`）。跳过 `disabled: true` 或 `remaining_fraction < 0` 的项，按当前 `model.id` / `model.display_name` 匹配对应模型家族，将短窗口（如 `5h`）与周窗口（`weekly`/`7d`/`1w`）拆开展示：左侧短窗口取最紧项并附未来重置倒计时（优先 `reset_in_seconds`，否则按 `reset_time` 计算），右侧周窗口仅展示百分比、不展示重置时间（如 `79% 3h 16m · 85%`）。
- **外部文本清洗**：`agy` 的 `RenderCustom` 按 `\n` 切行且原样输出 ANSI，所有来自路径、git、payload 与异常消息的文本进入输出前均过 `sanitizeDisplay`（剥除 CSI/OSC 转义与控制字符），避免终端转义注入或撑破双行布局。
- **git**：探测一律 `--no-optional-locks`（不抢 `index.lock`）；从 cwd 向上找 `.git`，但不取 `$HOME` 下的。`readGitStatus` 的返回值区分两种语义：`undefined` 表示不在仓库里，清空 git 段；`null` 表示探测失败，保留缓存里的上次状态。
- **缓存**：`$TMPDIR/agy-statusline/<sha1(cwd) 前 16 位>.json` 存运行时版本（TTL 10 分钟）与上次成功 git 状态；`$TMPDIR/agy-statusline/cache-seen.json` 存已出现过缓存读取的 `conversation_id`。均采用临时文件 + rename 原子写。
- **Node 路径**：`~/.gemini/antigravity-cli/settings.json` 的 `statusLine.command` 写 Node 24 的绝对路径（原因同 `claude/AGENTS.md`：在 `nvm use 20/22` 的 shell 里启动会话时，`PATH` 上的旧 Node 载不了 `.ts` 或 `import.meta.main` 为 `undefined`）。nvm 删除该版本时同步更新 settings 与 README。
- **测试隔离**：端到端测试经 `run()` 为每次运行指定独立的 `TMPDIR`；手动验证同样指定 `TMPDIR`，不要往真实缓存目录写入测试数据。
- **Antigravity CLI 升级**：重新核对 `StatusLineData` 字段（`model`、`context_window`、`current_usage`、`quota`、`cycle_mode`、`sandbox`、`vim`、`subagents`、`task_count`、`terminal_width`）、`StatusLineRunner.run` 的失败计数与切行逻辑、`RenderCustom` 的边距行为；更新 README 与本节中的已验证版本号。

---

# README 规范

README 用英文撰写，行为变更时同步更新。包 README 章节顺序固定：`# <包名>` 一段定位（做什么、关键行为、非目标）→ `## Features` → `## Usage` → `## Install` → `## Development` → `## Compatibility`（无则省略）。根目录暂无 README，新增第二个包时再加（只做包清单与导航）。
