# omp-tools

`omp-tools` 是 OMP 的本地包管理扩展。它从一份 [mise.toml](mise.toml) 准备命令行工具、Python 虚拟环境和 JavaScript 依赖，供 OMP 的 Bash、Eval 和 `pm` 工具使用。它不要求每个工作项目都安装一套依赖。

## 快速开始

### 从 GitHub 安装

在终端运行：

```sh
omp plugin install github:chaorenex1/omp-tools
omp plugin list
```

确认列表中已启用 `omp-tools`。重启 OMP 后，输入 `/pm` 查看状态，或用 `/pm capabilities` 浏览工具。

### 更新插件

```sh
omp plugin upgrade omp-tools
```

更新后重启 OMP。`omp plugin upgrade` 更新插件本身；会话里的 `/pm update` 只更新插件管理的工具包。

### 准备基础工具

查看能力和示例不需要安装工具包。需要使用基础包时，在 OMP 中执行 **`/pm sync`**。首次下载需要网络和系统 `tar`（Windows 可用 `tar.exe`），建议在启动 Eval 内核前完成。已有环境会直接复用。

## 启动提示与按需查询

插件在模型收到首轮请求前附加平台、环境状态、分组简介、选用策略和查询入口。`+` 表示默认或持久启用，`-` 表示可选组未启用，不是单包安装结果。启用 LSP 时提示如何按定义或类型筛选；禁用时明确提示不能做语义校验。完整目录和代码示例只在查询时返回。

| 想知道什么 | OMP 会话命令 |
| --- | --- |
| 有哪些任务组和语言 | `/pm capabilities` |
| 比较文件可用哪些命令和库 | `/pm capabilities compare` |
| TypeScript 有哪些解析器、格式化器、语言服务和重构库 | `/pm capabilities ts` |
| 如何在两种 Eval 中写结构化规则、预览差异 | `/pm help ast` |
| 如何按定义筛选，再提交已审阅的改动 | `/pm help refactor` |

Agent 可直接调用 `{"action":"capabilities","args":["ts"]}`。Bash 使用 `pm help ast`；Python Eval 使用 `from omp_pm import pm; print(pm('help', 'ast'))`；JS Eval 使用 `import {pm} from 'omp-pm'; console.log(await pm('help', 'ast'))`。这些入口都只读取本地信息。要确认某条系统命令是否能启动，再用 `pm lang doctor` 指定语言和能力。

## 在 OMP 中使用

| 入口 | 示例 | 用途 |
| --- | --- | --- |
| 会话命令 | `/pm` | 离线查看当前环境与最近的失败原因 |
| Bash | `pm info difftastic` | 查看命令别名、来源、版本及路径 |
| Python Eval | `from omp_pm import pm; print(pm('groups'))` | 查询完整分组 |
| JavaScript Eval | `import {pm} from 'omp-pm'; console.log(await pm('status'))` | 查询同一份状态 |
| Bash | `dust --version` | 直接调用命令行工具 |
| Python Eval | `import psutil; print(psutil.cpu_count())` | 在使用 PM 环境时导入 Python 包 |
| JavaScript Eval | `import { diffLines } from 'diff'; console.log(diffLines('a', 'b'))` | 按包名导入 JS 依赖 |
| Agent 工具 `pm` | `{"argv":["python","-c","import sys; print(sys.executable)"]}` | 显式使用 PM 虚拟环境，不经过 shell |

`/pm` 和 Agent 的 `pm` 工具默认显示状态摘要。`/pm list` 按可用状态和分组列出工具，`/pm list quality` 只看指定组，`/pm info NAME` 查看版本、路径和来源。Agent 只需填写本次操作用到的参数。完整结果保留在工具的 `details` 中；Bash 的 `pm status`、`pm sync`、`pm list` 输出可跨行的 JSON，Python 和 JS Eval 仍返回对象或数组。

传入 `argv` 时，每个参数单独占一项；管道和重定向请用 Bash。`pm` 在当前工作区运行命令，只有 `mise` 在 PM 私有目录运行。

Agent 也可以调用 `pm`，例如 `{"action":"ensure","packages":["ruff"]}`、`{"action":"install","groups":["quality"]}`。所有入口共享平台状态。`pm run` 只影响子进程；已运行的 Python 内核可能仍引用上一代依赖，不会为更新工具而丢失变量。可显式重置内核，或直接用 `pm run python …`。

| 操作 | 用途 |
| --- | --- |
| `pm list`、`pm groups`、`pm search diff`、`pm which difft` | 离线查目录；能力标签不是安装开关。内置工具由宿主提供 |
| `pm install --group code`、`pm install lizard` | 持久启用组或指定包，不改仓库清单 |
| `pm ensure lizard` | 临时准备单包，不启用整个 `quality` 组；`pm sync` 恢复持久选择 |
| `pm remove --group code --dry-run` | 预览停用范围。去掉 `--dry-run` 使选择生效，不删除仍被引用的环境 |
| `pm doctor` | 检查命令、Python 导入、JS 依赖及状态记录 |
| `pm repair`、`pm reinstall` | 按已记录的版本和锁文件重建，失败保留上次激活结果 |
| `pm outdated`、`pm update --dry-run` | 前者联网查询，后者查看清单约束和当前版本 |
| `pm update`、`pm rollback` | 按清单重建或切换到上一代。固定版本必须先改清单 |
| `pm clean --dry-run`、`pm gc --dry-run` | 预览缓存和无主环境；移除预览参数才删除。保留当前、上一代及会话引用的路径 |

在 OMP 的 Bash 里，`skillshare`、Cloudflare Wrangler（`wrangler`）和 GitHub CLI（`gh`）可直接运行，也可用 `pm run`。已有命令时直接复用；缺失时 PM 先执行 `pm ensure <命令>`，再运行原命令，不启用整个 `extra` 组。例如 `gh --version` 只按需准备 GitHub CLI；`pm run wrangler --version` 还会按需准备 Node.js ≥ 22.19.0。要在 `pm sync` 后保留这些工具，用 `pm install skillshare wrangler gh`。

设置 `OMP_PM_AUTO_INSTALL=0` 可禁止隐式准备，仍可通过 `pm sync` 或 `pm install` 明确安装。只管理清单内的包，不根据 Bash 字符串猜测依赖。

## 默认工具

| 任务 | 主要命令和库 |
| --- | --- |
| Inspect：检查机器和项目 | `fastfetch`、`dust`、`tokei`、`hyperfine`、`psutil`、`py-cpuinfo`、`charset-normalizer` |
| Observe：观察文件变化 | `watchexec`、`watchfiles` |
| Compare：比较代码、数据和图片 | `difft`、`deepdiff`、`rapidfuzz`、`numpy`、`pillow`、`diff`、`fast-deep-equal`、`pngjs`、`pixelmatch` |
| Snapshot：备份和校验 | `restic`、7-Zip、`blake3`、`pathspec`、`picomatch` |
| CSV 解析 | `papaparse` |

这些是可调用的包和命令，不是四条新的 OMP 斜杠命令。具体可用项取决于平台。

## 启用可选组

执行 `/pm install --group media --group data`。如果要给新用户设置不同的默认组，在扩展的 [mise.toml](mise.toml) 中设置：

```toml
omp_groups = "media data"
```

多个组用空格分隔，空字符串表示只用默认工具。已保存的个人选择优先。直接在仓库运行 `mise install` 不会应用这套筛选规则。

| 组 | 增加的工具或库 |
| --- | --- |
| `code` | Ruff、Biome、typos、actionlint、ShellCheck、shfmt |
| `lang-python` | Pyright 和 basedpyright；只需一种时用 `pm lang ensure py lsp` |
| `lang-node`、`lang-web` | Node.js、TypeScript、typescript-language-server |
| `lang-go`、`lang-rust` | Go（含 gofmt）、独立的 rust-analyzer |
| `refactor` | LibCST、ts-morph，默认不安装 |
| `quality` | jscpd、Knip、Lizard、dependency-cruiser |
| `media` | FFmpeg、FFprobe、ImageMagick、`pdftotext`、SoundFile |
| `vision` | scikit-image、SciPy、OpenCV headless |
| `data` | `yq`、Miller (`mlr`)、DuckDB、Polars、openpyxl、PyYAML、lxml、msgpack |
| `profile` | `py-spy`、memory-profiler |
| `gpu` | `nvidia-ml-py`，不包含 NVIDIA 驱动 |
| `extra` | `btm`、`delta`、`procs`、`rclone`、`zstd`、`skillshare`、`wrangler`、`gh`、xxhash、fast-glob、chokidar |

## 检查代码和项目质量

运行 `/pm install code quality`，两组也可单独启用。下面的命令在 OMP Bash 中运行，路径按项目调整。

| 组 | 检查内容 | 示例 |
| --- | --- | --- |
| `code` | Python 代码 | `ruff check .` |
| `code` | JavaScript、TypeScript 和 JSON | `biome check .` |
| `code` | 标识符和文档拼写 | `typos` |
| `code` | GitHub Actions 工作流 | `actionlint` |
| `code` | Shell 脚本问题和格式差异 | `shellcheck script.sh`、`shfmt -d script.sh` |
| `quality` | 重复代码 | `jscpd src` |
| `quality` | 函数复杂度 | `lizard src` |
| `quality` | 未使用的文件、导出和依赖 | `bun --bun run knip` |
| `quality` | 模块依赖图 | `bun --bun run depcruise --no-config --output-type json src` |

Knip 和 dependency-cruiser 的默认启动脚本依赖 Node.js。上面的命令显式使用 Bun，无需额外安装 Node.js。Windows ARM64 跳过没有原生发行物的 ShellCheck 和 shfmt。`code` 组中的 `sh` 是 `aqua:mvdan/sh` 的工具 ID 末段，实际命令是 `shfmt`。

## 按语言准备工具

`pm lang list` 列出 `mise.toml` 的 `omp_lang_*` 映射。`pm lang info ts` 显示候选包、安装状态和默认计划。下面各行可单独使用：

```sh
pm lang ensure ts --dry-run
pm lang ensure ts lsp format
pm lang install py lsp=basedpyright
pm lang doctor py lsp=basedpyright
pm lang ensure go format
pm lang ensure py refactor
pm lang ensure ts refactor
```

- `ensure` 是临时准备，`install` 持久保存。省略能力时选择解析器、格式化、Lint、首选语言服务和运行时，不装 `refactor`。指定能力时只增加所选项及依赖，复用既有基础环境。`--dry-run` 不安装、不启动服务；`doctor` 检查文件和命令，不代表当前项目已连接 LSP。
- TS/JS 的语言服务会带上 Node.js 和 TypeScript。Python 首选 Pyright，可指定 `lsp=basedpyright` 或 `lsp=ruff`。选择只决定准备哪些包；服务是否启动、同一项目用哪个服务仍由 OMP 的 LSP 配置决定。
- `system:gopls` 和 `system:rustfmt` 只探测系统命令，不从源码编译。缺少它们时可单独准备 `go format` 或 `rs lsp`。rust-analyzer 不包含 Rust 工具链或标准库源码。
- 专用库由 Eval 直接调用，如 `from libcst import parse_module` 或 `import {Project} from 'ts-morph'`。`restartRequired` 表示虚拟环境或 JS 依赖目录发生变化，不代表必须重启 OMP。可立即使用 `pm run`；如果已有 Eval 内核仍在使用旧包，保存变量后再重置该内核。

## 在 Eval 操作 AST

基础环境支持 Python、TypeScript、TSX、JavaScript 和 JSX，不需要安装 `code`。文本搜索用 grep；结构搜索和改写可用 OMP 的 `ast_grep`、`ast_edit` 或下列节点 API；跨文件语义重命名交给 LSP。

```python
from omp_ast import parse
tree = parse('fetch(url(1), {signal});', 'ts')
call = tree.find('fetch($URL, $OPTS)')
print(call.get_match('URL').text(), tree.range(call))
print(tree.rewrite('fetch($URL, $OPTS)', 'request($URL, $OPTS)').diff)
```

```js
import {parse, ensure} from 'omp-ast'
const tree = parse('print(nested(1))', 'py')
console.log(tree.find('print($X)').getMatch('X').text())
console.log(tree.rewrite('print($X)', 'log($X)').diff)
await ensure('rust')
await ensure('go')
```

`parse_file(path)` / `parseFile(path)` 按后缀识别，第二参数可指定语言。`tree.root()` 返回根节点，`tree.range(node)` 统一为从 0 开始的 UTF-8 字节半开区间，原生索引在 Python 中按字符、JS 中按 UTF-16 计。`rewrite` 只返回新文本、差异与匹配数。`pm ast list`、`pm ast info rust`、`pm ast installed`、`pm ast doctor` 只查询。Python 原生绑定已包含 Rust、Go；JS 用 `ensure` 或 `pm ast install rust` 按需准备语法，同一会话保留旧节点。每个动态语法复用独立 N-API 镜像，绕开重复注册被忽略的限制。

多文件改写先看预览。默认排除依赖、构建目录和符号链接。JS 使用 `import {scan, preview, apply} from 'omp-ast/workspace.js'`，选项为 `include`、`maxFiles`、`maxMatches`。`apply` 先校验并暂存全部文件；发布中途失败时逆序恢复已经替换的文件。检查逐文件状态：`rolled_back` 表示已恢复；`rollback_conflict` 表示检测到外部改动并保留现场；`rollback_failed` 需手动处理。单个替换是原子的，跨文件不保证崩溃恢复，检查与替换之间仍有竞争窗口。

```python
from omp_workspace import preview, apply
plan = preview('src', lambda text, path: parse(text, 'py').rewrite('print($X)', 'log($X)'),
               include=lambda path: path.endswith('.py'), max_matches=20)
for change in plan['files']:
    print(change['path'], change['diff'])
# 确认差异后再单独执行 apply(plan)
```

恢复失败或发现冲突时，若原始备份已通过校验，返回值会提供 `recoveryPath`。先对比备份和当前文件，手动恢复或合并后再删除备份。

### 可复用规则与语义筛选

```js
import {search, previewMatches} from 'omp-ast/rules.js'
const rule = {
  language: 'ts', pattern: '$FN($$$ARGS)',
  where: {FN: {kind: 'identifier', regex: '^request$'}},
  notInside: 'function legacy($$$PARAMS) { $$$BODY }',
  replacement: 'nextRequest($$$ARGS)'
}
const hits = search('.', rule)
const plan = previewMatches('.', rule, hits.filter(hit => hit.path.startsWith('src/')))
console.log(plan.files.map(file => file.diff))
```

同一份 JSON 规则可用 `all`、`any`、`not`、`inside`、`notInside` 和 `has` 组合条件。Python 用 `from omp_rules import search, preview_rule, preview_matches`；JS 的 `previewRule` 可直接预览全部命中。搜索和预览均不写文件。结果含捕获文本、UTF-8 字节区间和源文件摘要，源文件变化后要重新搜索。

同名函数可能指向不同定义。需要确认符号身份时，使用 **OMP 的 `pm` 工具**，而不是独立 CLI。例：只把定义在 `src/api.ts` 第 3 行的 `request` 改为 `nextRequest`。

```json
{
  "action": "refactor",
  "paths": ["src/client.ts"],
  "rule": {
    "language": "ts", "pattern": "$FN($$$ARGS)",
    "where": {"FN": {"kind": "identifier", "regex": "^request$"}},
    "replacement": "nextRequest($$$ARGS)"
  },
  "guard": {"capture": "FN", "definition": {"path": "src/api.ts", "line": 3}}
}
```

`paths` 是相对工作区的具体文件列表，使用 `/`。`capture` 不带 `$`。定义行号和可选 `column` 从 1 开始；列按服务器位置编码计算，通常为 UTF-16。`guard.type` 只比较可识别的悬停类型拼写，不判断类型兼容性；与 `definition` 同时给出时两者都要满足。无法验证时停止，不降级为文本替换。

检查 `candidates`、`accepted` 和每个 `diff` 后，用 `{"action":"refactor","args":["apply","返回的 token"]}` 提交。会话只保留最新预览，令牌只能使用一次。提交时重新检查语义条件和文件摘要，写后诊断见 `diagnostics`。这个入口不替代 LSP 的全项目符号重命名。

### AST 写回后的格式化与诊断

- Python / JS Eval 的 `preview` 先在内存中改写，再把可用格式化器的输出纳入 Diff。`apply(plan)` 校验原文件、语法及结果摘要，写入已预览的字节。只想应用原始改写时，用 `preview(..., format=False)` 或 `preview(..., {format: false})`。
- OMP 内置 `ast_edit` 的提案不改文件。`resolve` 实际应用后，扩展才对本次写入的工作区文件做格式化；这一步可能产生原提案以外的排版变化。设置 `OMP_PM_AST_FORMAT=0` 再启动 OMP 可关闭自动格式化。
- Python 用 Ruff，JS/TS、JSX/TSX 用 Biome，Go 和 Rust 在 PATH 有 `gofmt` 和 `rustfmt` 时使用。`pm ensure ruff biome` 可准备前两者。不会为一次编辑自动下载工具；缺失或失败时保留原始改写并报告原因。
- 在 OMP 内，扩展会在工具返回时把最终内容同步到启用的语言服务，在结果末尾追加 `AST post-edit`。诊断以项目标记和已安装服务为准，例如 `ruff.toml` + `ruff server`、`tsconfig.json` + `typescript-language-server`。禁用 LSP、无服务、超时或写后又被修改都不算通过。`apply` 的 `ok` 仅表示写入结果，诊断不回滚文件。独立运行的脚本不启动 OMP 语言服务。

## 添加其他工具

- 二进制：优先选有预编译发行物的后端。组成员用工具 ID 的最后一段。命令名不同时，在 `[vars]` 设置 `omp_exe_<名称>`，例如 `omp_exe_difftastic = "difft"`。
- Python：把包约束逐行加入 `omp_python`。只安装 wheel，不从源码构建。
- JavaScript：把 `包名@版本` 逐行加入 `omp_javascript`。安装时禁用生命周期脚本。优先选纯 JS 包。
- 用 `omp_desc_<名称>` 说明单个工具的用途，例如 `omp_desc_lizard = "Measure function length and cyclomatic complexity"`。`pm search cyclomatic` 可按用途搜索。用 `omp_cap_<任务>` 添加任务标签，不要把只用于分类的标签写成安装组。
- 新条目若不属于任何组，默认启用。添加前检查目标平台的发行物；用 `os` 限制系统或架构，用 `omp_skip_musl` 等排除不兼容的包。

格式化器、类型检查器和测试运行器若已在项目中固定版本，优先运行项目脚本，避免与 CI 结果不一致。

## 环境与平台限制

- **系统优先**：先探测系统的 `uv`、Python 和 Bun，缺少时由 mise 补齐。普通 CLI 也优先复用已有命令。清单中的版本不强制替换系统版本。
- **独立环境**：默认缓存位于 `~/.omp/pm/<平台>/`。私有 mise 首次下载会校验 SHA-256，此后最多每 24 小时检查一次自身更新。扩展不使用 Conda、Cargo 或 Go 后端安装工具。
- **项目优先**：已有 `VIRTUAL_ENV`、`CONDA_PREFIX` 或工作区 `.venv/pyvenv.cfg` 时，扩展不覆盖项目的 Python 环境。要明确使用 PM 的 Python，请通过 `pm` 调用 `python`。系统 Python 低于 3.11 时，PM 会请求 uv 管理的 Python 3.13 创建独立环境。
- **平台**：目标包括 Windows、macOS、Linux 的 x64 和 ARM64，Linux 区分 glibc 和 musl。7-Zip 在 Windows、macOS、Linux 上分别调用 `7za`、`7zz`、`7zzs`。Windows ARM64 不自动安装 `restic`；Linux musl 跳过 FFmpeg、ImageMagick、OpenCV 等。Linux 上的 ImageMagick 需要系统提供 `libgomp.so.1`。
- **语言工具**：Intel macOS 不自动安装当前固定版本的 LibCST；Windows ARM64 的 Python 3.11、3.13 缺少依赖 wheel。Linux ARM64 musl 不自动安装 rust-analyzer。`pm lang info` 会显示平台限制；Python 版本标记由 uv 根据实际解释器判断。

`ast-grep-py` 与 `@ast-grep/napi` 固定 0.51.4。Python 绑定不可用时，`omp_ast` 通过 Bun 解析真实语法树，不用正则模拟。以下为常规 CPython 3.11–3.15 的发行物范围；可运行不等于已通过 OMP Eval 验收。

| 平台 | Python wheel | N-API | Python、Rust、Go 动态语法 |
| --- | --- | --- | --- |
| Windows x64 | 有 | 有 | 有 |
| Windows ARM64 | 无 | 有 | 无；不能保证 Python 源码可解析 |
| macOS x64 / ARM64 | 有 | 有 | 有 |
| Linux glibc x64 / ARM64 | glibc ≥ 2.28 | 有 | 有 |
| Linux musl x64 / ARM64 | 无，使用桥接 | 有 | Linux 发行物未区分 libc |

**实测范围（OMP 19.9.1、独立 Bun 1.4.4）**：

- Windows x64（Python 3.14.6）和 Debian 12 x64（Python 3.15.3）：真实 OMP 启动摘要、Bash 单包准备、Agent 状态、Python / JS Eval 分别解析及改写 Python 和 TypeScript、连续加载 Rust 和 Go、旧节点保留以及文件冲突拒写。验收使用本地回环驱动工具调用，不向远程模型发送请求。
- Alpine 3.24 x64（Python 3.15.3）：普通 Bun 及 Python → Bun 桥接通过。官方 Linux x64 OMP 二进制需要 glibc，Alpine 的 `gcompat` 仍缺少符号，未通过编译版 OMP 验收。
- macOS 两种架构以及 Windows、Linux 的 ARM64 仅查发行物，未做运行验收。

## 开发验证

在仓库根目录使用 Bun。`smoke` 会在临时目录下载并运行真实工具，需要联网。

```sh
bun install --ignore-scripts
bun run check
bun test
# 需要已安装 OMP；隔离验证首轮请求、工具发现和两种 Eval，不准备基础包
bun run smoke:discovery
bun run smoke
bun run smoke:recovery
bun scripts/ast-platforms.ts
bun scripts/language-platforms.ts
# 将 OMP_PM_MODULES 指向含 AST 依赖的 node_modules，并将 ruff、biome、typescript-language-server 放入 PATH
bun scripts/omp-smoke.ts --post-edit
bun run smoke:omp
```

[CI](.github/workflows/pm.yml) 在 Windows、macOS 和 Ubuntu 上执行类型检查、单元测试、普通进程冒烟及恢复测试。`ast-platforms.ts` 另查发行物，`smoke:omp` 需已安装 OMP，验证实际会话，不能用普通进程的结果代替。