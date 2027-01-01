# OMP Tools 实现计划：PM 管理与多语言 AST

## 1. Overview

**目标**：OMP 启动时就知道有哪些工具组、哪些能力当前可用。用户和 Agent 能从同一份目录查询和准备工具。Python Eval 和 JS Eval 都能直接分析 Python、TypeScript 源码，先预览结构化改写，再决定是否写入。遇到其他语言时只准备所需解析器。

**状态**：八项实现已落地，按平台验收。下文保留原始基线与验收条件；实际命令、运行方式和平台限制见 [README](../README.md)。勾选实现任务不代表所有平台均已通过真实 Eval。

**Priority**：先让 PM 能在未安装、断网及安装失败时回答查询；再交付两个 Eval 内核的基础 AST 能力；最后扩展语言和多文件编辑。环境维护可以独立推进，不阻塞基础 AST。

### 1.1 范围与交付顺序

| ID | 用户可观察的结果 | 任务 |
| --- | --- | --- |
| REQ-001 | 启动即发现 PM、分组和当前状态，查询不触发安装 | T001、T003 |
| REQ-002 | `/pm`、Agent、Bash、两种 Eval 共享工具选择和安装结果 | T002、T003 |
| REQ-003 | 两种 Eval 均可操作 Python 和 TypeScript AST，无需先安装整组检查器 | T004、T005 |
| REQ-004 | 结构化搜索、捕获、编辑预览及受控写回 | T005、T007 |
| REQ-005 | 其他语言按需准备，加载失败不破坏已有会话 | T004、T006 |
| REQ-006 | 可定位故障、修复、更新、回退并清理旧环境 | T002、T008 |

### 1.2 当前起点

- [index.ts](../index.ts) 在主会话启动时调用 `prepare()`，`/pm` 和 Agent 工具也等待同一初始化结果。安装失败时，查询路径本身也会受影响。
- [src/pm.ts](../src/pm.ts) 已能复用系统工具、调用 mise、组装环境并执行命令。每次准备仍会运行 `mise install`。保留 `pm({ argv })`、项目虚拟环境优先和私有 mise 工作目录。
- [src/packages.ts](../src/packages.ts) 解析清单时已过滤未启用和不适用的包，无法直接列出完整目录。已有按输入哈希分目录的 Python、JS 环境；`.installed` 标记不等于依赖通过功能检查。
- [mise.toml](../mise.toml) 已有 `code`、`quality` 等可选组。Inspect、Observe、Compare、Snapshot 目前主要依靠注释分类。不要把新增的基础 AST 能力绑到整个可选 `code` 组。

### 1.3 设计约束与待验证假设

1. **一个声明源**：只在 `mise.toml` 维护包名、版本约束、平台条件、能力说明和语言映射。用户选择与安装记录留在 PM 私有目录，不反写插件仓库。继续使用系统优先、预编译包优先、mise + uv + Bun；不引入 Conda，不自动编译解析器。
2. **能力和安装分开**：一个包可以服务多个能力。先取默认项、已启用组和显式请求的并集，再按平台过滤、去重。记录跳过原因。停用一个组不能删除仍被其他组使用的包。
3. **按能力选择工具**：文本用 grep；结构匹配、变换用 AST；定义、引用和语义重命名用 LSP。复用 OMP 的 `ast_grep`、`ast_edit`，不重写其 CLI。Eval 直接操作节点是独立验收项，不能用执行 CLI 并返回文本代替。
4. **[ASM-001] 默认语言**：以 Python、TypeScript 为必测项；同时覆盖 TSX、JavaScript、JSX 等内置语法，不为此预装其他语言包。默认可用指首次基础环境就绪后不需要手动启组，不要求阻塞 OMP 启动。
5. **[ASM-002] 绑定选型**：先试 `ast-grep-py` 和 `@ast-grep/napi`。JS 解析 Python 还需验证 `@ast-grep/lang-python`。候选版本 `0.51.4` 的 Python 绑定缺少 Windows ARM64 和 musl wheel；不能依据 JS 主包的平台列表推断动态语法也能运行。以 T004 的实测结果决定清单，不以发行物存在代替运行通过。

## 2. Task List

### Phase 1: PM 管理与启动发现 [code]
- [x] T001: 建立可离线查询的完整工具目录。
- [x] T002: 按选择增量安装并发布可用环境。
- [x] T003: 接通命令、Agent、Bash、Eval 和启动摘要。

### Phase 1-R: Review Gate [orchestrator]
- [x] T001-R: 核对离线启动与入口一致性。独立代码评审、`bun test` 和 `bun run smoke:omp` 已覆盖。

### Phase 2: 双内核基础 AST [code]
- [x] T004: 验证绑定、语言包和平台组合，记录后端选择。
- [x] T005: 提供节点查询、捕获、遍历及内存改写。

### Phase 2-R: Review Gate [orchestrator]
- [ ] T004-R: Windows x64、Debian x64 的四种跨语言组合已通过；其余平台按 [实测范围](../README.md) 保留缺口，不计整体通过。

### Phase 3: 按需语言与结构化编辑 [code]
- [x] T006: 按需加载扩展语言，不重启现有 Eval 会话。
- [x] T007: 对工作区提供有范围限制的扫描、差异预览和写回。

### Phase 3-R: Review Gate [orchestrator]
- [x] T006-R: 独立评审核对语言切换和编辑冲突，`bun run smoke:omp` 覆盖同一会话的节点保留和冲突拒写。

### Phase 4: 环境维护 [code]
- [x] T008: 提供诊断、修复、版本更新、回退及清理。

### Phase 4-R: Review Gate [orchestrator]
- [x] T008-R: 独立评审核对故障恢复与并发使用；`bun run smoke:recovery` 覆盖修复、回退、取消、并发以及 GC 保护。

## 3. Task Details

### T001: 离线工具目录
- kind: backend
- Requirement ID: REQ-001
- Dependencies: None
- Target files: `mise.toml`、`src/packages.ts`、`src/pm.ts`、`src/pm.test.ts`
- 将清单解析拆成“读取全部条目”和“生成当前平台安装计划”。分开记录工具 ID、可执行名、导入名、能力标签、安装组及来源。把内置工具作为可发现能力，不能交给 mise 安装。
- `list`、`groups`、`info`、`which`、`search` 和 `status` 只读清单、状态快照及必要的本地路径。区分未启用、未安装、准备中、可用、损坏、不支持和未验证；没有证据时不报可用。
- Done criteria: 空缓存断网时仍能列出 `quality`，不下载 mise；`difftastic` 可查到 `difft`；Windows ARM64 可查到跳过 `shfmt` 的原因。未启用组不因查询而安装。

### T002: 安装选择与环境切换
- kind: backend
- Requirement ID: REQ-002、REQ-006
- Dependencies: T001
- Target files: `src/pm.ts`、`src/packages.ts`、`src/mise.ts`、`src/pm.test.ts`
- `install` 持久启用组或单包；`ensure` 只准备本次请求及必需依赖，不永久启用整组；`remove` 取消选择，物理删除交给 `gc`；`sync` 对齐已保存的选择。拒绝清单外的自动安装，不解析任意 Bash 文本猜测依赖。
- 首次使用以 `omp_groups` 为默认值。后续在 PM 私有目录保存用户选择；平台目录保存当前及上一代环境引用、实际解析版本和最近一次失败原因。记录系统工具来源，不升级或删除系统工具。
- 在现有安装锁内重读选择，比较清单、平台、运行时与已安装记录。命中有效缓存则跳过安装；否则准备候选环境，验证命令、包导入和可执行路径后原子切换引用。失败或取消不发布半成品，不覆盖上次可用选择。
- Done criteria: 两个窗口同时请求同一工具只安装一次；共享依赖在一个组停用后仍可用；断网、进程中断和无效包均不影响旧环境。二次启动不重复执行 `mise install`。

### T003: 同一管理逻辑，多个入口
- kind: backend
- Requirement ID: REQ-001、REQ-002
- Dependencies: T002
- Target files: `index.ts`、`src/pm.ts`、`src/eval-packages.ts`、新增 `src/cli.ts`、`scripts/smoke.ts`、`README.md`
- `/pm` 命令、Agent 的 `pm` 工具、Bash 的 `pm` 命令和两种 Eval 调用同一组操作。保留无参数状态查询与 `argv` 执行方式。先验证 Eval 能否调用扩展工具；若不能，使用同一 CLI 的 JSON 输入输出，不维护第二份状态。
- 会话启动先注册查询入口，再从本地目录生成简短摘要：PM 用途、分组简介、启用状态和按需查询方式。通过 OMP 实际支持的上下文接口交给 Agent，不以用户通知代替。同步后刷新；子会话复用发现结果，不重复安装。
- `ensure` 返回实际路径、版本、来源、可用入口及是否需要重启内核。已启动的 Bash 或 Eval 不能复用新环境时，提供显式 `pm run` 路径，不假设子进程能改变父进程环境。
- Done criteria: 在真实 OMP 会话首轮能发现未启用的 `quality`；从 Bash 准备单包后，Agent 和两种 Eval 查到同一状态。项目 `.venv`、既有 JS 包和用户变量不被覆盖。关闭自动安装后，查询可用，缺包请求明确提示手动安装方式。

### T001-R: Review Gate for Phase 1
- kind: test
- Dependencies: T001、T002、T003
- Done criteria: T001、T002、T003 各自的 spec-review 和 spec-test 均为 PASS；保存空缓存、热启动、并发及失败恢复的结果。

### T004: 确认每种语言的实际解析路径
- kind: test
- Requirement ID: REQ-003、REQ-005
- Dependencies: T001-R
- Target files: 新增 `scripts/ast-smoke.ts`、`.github/workflows/pm.yml`、`README.md`
- 先在隔离环境试装，保留 uv 只用 wheel、Bun 禁用安装脚本的策略。分别在 Python Eval、JS Eval 中导入绑定并解析 `.py`、`.ts`，不能仅验证外部 Python 或 Bun 进程。检查原生模块、动态语法库及其传递依赖是否实际可加载。
- 平台矩阵：Windows、macOS、Linux glibc、Linux musl 各测 x64 与 ARM64；Python 按 3.11–3.15 检查 wheel。每格区分“发行物可用、安装通过、真实 Eval 通过、未验证、不支持”。记录版本、执行环境和失败原因；无硬件时只写已验证层级。
- 原生绑定缺失时，验证另一可用后端能否通过隔离进程提供节点查询、捕获及改写。不能满足时报告具体平台缺口，不以正则代替 AST，不阻断其他 PM 功能。
- Done criteria: 每个目标组合都有证据或明确缺口；只允许已验证路径进入清单。基础能力缺口保留为未通过，不能把跳过算作验收成功。

### T005: 双内核直接操作 AST
- kind: backend
- Requirement ID: REQ-003、REQ-004
- Dependencies: T004
- Target files: `mise.toml`、`src/packages.ts`、`src/eval-packages.ts`、新增 `runtime/omp_ast.py`、`runtime/omp-ast/index.js`、`scripts/ast-smoke.ts`、`README.md`
- 提供 Python `omp_ast` 和 JS `omp-ast` 薄封装。按各语言习惯提供 `languages`、`detect`、`parse`、文件解析、单个及批量查找、变量捕获、节点遍历、`rewrite` 和 `diff`。原生后端保留访问底层节点的入口。显式语言优先于扩展名；无法判断时请调用方指定语言。
- 统一结果中的文件、语言、节点类型、捕获文本及范围。内部以 UTF-8 字节半开区间计算编辑，返回行列时声明单位；分别转换 Python 字符位置和 JS UTF-16 位置。内存改写返回新源码与差异，不改磁盘。
- Done criteria: 下表四格分别在真实 Eval 中运行。每格都要找到跨行调用、提取嵌套参数、跳过字符串与注释中的同名文本，并在改写后重新解析。另测中文、非 BMP 字符、CRLF、空结果、语法错误和重复执行。

| Eval 内核 | Python 源码 | TypeScript 源码 |
| --- | --- | --- |
| Python | 匹配 `print($X)` 并预览替换 | 匹配 `fetch($URL, $OPTS)` 并提取 URL |
| JavaScript | 匹配 `print($X)` 并预览替换 | 匹配 `fetch($URL, $OPTS)` 并提取 URL |

### T004-R: Review Gate for Phase 2
- kind: test
- Dependencies: T004、T005
- Done criteria: T004、T005 各自的 spec-review 和 spec-test 均为 PASS；声明已支持的平台必须有对应的双内核实测记录。未启用 `code` 时也能完成基础语言用例。

### T006: 动态语言按需准备
- kind: backend
- Requirement ID: REQ-005
- Dependencies: T004-R
- Target files: `mise.toml`、`src/pm.ts`、`src/cli.ts`、`runtime/omp_ast.py`、`runtime/omp-ast/index.js`、`scripts/ast-smoke.ts`
- 用清单声明语言 ID、别名、文件扩展名、各后端内置能力、可选包和平台约束。`pm ast list/info/installed/doctor` 只查询；`pm ast install` 和 Eval 的 `ensure` 走 T002。优先用内置语法，有额外依赖时才下载。
- 选两种已验证的非基础语法测试连续加载，候选 Rust、Go。按 [JS 绑定的单次注册限制](https://ast-grep.github.io/guide/api-usage/js-api#use-other-language)，同一进程一次注册完整语法集。新增语法时仅更换受影响的解析进程，保留 Eval 内核及变量。旧节点不能静默指向另一棵树。
- Done criteria: 首次启动没有额外语言下载；连续请求两种语法后，第一种仍能使用，重复请求不下载。第二次加载失败时第一种和基础语言仍可用。未知后缀、禁用自动安装、缺少预编译包分别返回可区分的结果。

### T007: 工作区结构化搜索与受控编辑
- kind: backend
- Requirement ID: REQ-004
- Dependencies: T004-R
- Target files: `runtime/omp_ast.py`、`runtime/omp-ast/index.js`、`index.ts`、`scripts/ast-smoke.ts`、`README.md`
- 由调用者指定目录、文件过滤和最大匹配数。默认排除依赖、生成目录和工作区外路径。先生成含文件摘要、匹配范围、替换内容和 Diff 的计划；仅在显式请求应用时写入。优先复用宿主已有的受控编辑入口。
- 写入前校验全部目标文件的内容摘要、范围冲突及修改上限；过期计划、重叠编辑和无法可靠解析的目标拒绝写入。逐文件报告结果，部分失败不得报告整体成功。跨文件符号重命名交由 LSP。
- Done criteria: 预览不改文件；预览后用户改动仍被保留；重复应用旧计划被拒绝。多文件改写只触及匹配节点，保留换行及无关文本，修改后重新解析并运行受影响项目的检查。

### T006-R: Review Gate for Phase 3
- kind: test
- Dependencies: T006、T007
- Done criteria: T006、T007 各自的 spec-review 和 spec-test 均为 PASS；另测同一会话加载新语言、预览并处理文件冲突的完整过程。

### T008: 环境维护与恢复
- kind: backend
- Requirement ID: REQ-006
- Dependencies: T001-R
- Target files: `src/pm.ts`、`src/mise.ts`、`src/packages.ts`、`src/cli.ts`、`index.ts`、`src/pm.test.ts`、`README.md`
- `doctor` 只读检查来源、实际版本、命令能否执行、Python 导入、JS 链接和环境记录。`repair`、`reinstall` 按已记录版本重建托管项，不能顺便升级。`outdated` 只查询；`update` 在清单约束内升级，固定版本必须先改清单。
- `rollback` 切回经验证的上一代。`clean` 只清临时缓存；`gc` 仅删除 PM 私有目录中不被当前、上一代或活动会话引用的内容。为活动代记录租用信息；Windows 文件占用时延后删除。更新与删除提供 `--dry-run`，列出路径和影响。
- Done criteria: 人为移除一个托管包后能定位并修复；升级失败时旧版本仍可执行；回退后版本与路径一致。两个并发会话分别占用不同代时，清理不删任一代或系统工具。

### T008-R: Review Gate for Phase 4
- kind: test
- Dependencies: T008
- Done criteria: T008 的 spec-review 和 spec-test 均为 PASS；比对清理预览与实际删除范围，记录跳过项。

## 4. Dependency Graph

```mermaid
flowchart LR
  T001 --> T002 --> T003
  T001 & T002 & T003 --> G1[T001-R]
  G1 --> T004 --> T005
  T004 & T005 --> G2[T004-R]
  G2 --> T006 & T007
  T006 & T007 --> G3[T006-R]
  G1 --> T008 --> G4[T008-R]
```

## 5. Parallel Execution Plan

- 第一批按 T001 → T002 → T003 实施。先让只读查询脱离安装流程，再迁移所有入口；避免每个调用方自行处理锁和环境切换。
- T001-R 后，T004 的平台验证和 T008 的恢复场景可并行。两者各用临时 PM 根目录，不能修改开发者的真实环境。`README.md`、`src/pm.ts` 等共享文件由同一集成者顺序合并。
- T004-R 后，T006 与 T007 可分别设计语言加载和编辑用例。两者都会修改 Eval 封装及冒烟脚本，写入按 T006、T007 顺序合并，再做联合验收。
- 沿用 [package.json](../package.json) 中的 `bun run check`、`bun test`、`bun run smoke`。新增 AST 用例接入 [CI](../.github/workflows/pm.yml)，区分普通进程和真实 OMP Eval 的结果；记录平台、架构、libc、解释器版本与跳过原因。

**本计划不包含**：自研解析器、通过源码编译补齐平台缺口、一次性预装全部语言、替代 LSP 或新增无关工具组。LibCST、ts-morph 等高级重构依赖只在有现有后端不能满足的具体用例后评估。
