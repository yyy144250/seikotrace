# SeikoTrace

在 Python 或 Node.js 服务里查清 Agent 的工具结果去了哪些请求、哪些内容被反复携带，以及改动后完成一次业务的成本有没有下降。两个 SDK 共用 [v1 数据协议](contracts/README.md)，各自可以在应用进程内完成采集和分析。无需采集器、数据库、SeikoGW 或桌面应用。

## 打开本地工作台

![三个独立演示应用中的 bundle-agent 概览，使用本机模拟计量](docs/images/workbench.png)

工作台随 SDK 提供。每次业务运行结束后，应用按需写入自己的文件或数据库。查看时再启动本机网页，关闭后数据仍在原处。

多个服务进程可用 [PostgreSQL 数据源](docs/postgres.md) 写入团队自己的库。工作台先显示服务端汇总的运行趋势，点击某段时间再查看具体调用。数据库驱动按需安装，原有内存和文件模式保持独立。

高并发服务可启用[有界批量采集与自动成本洞察](docs/collection.md)。比较相邻等长时段，区分业务量变化和每次运行费用变化，从异常时段进入模型与步骤明细。Python 和 TypeScript 也能直接获取结构化分析结果。Apple 芯片 Mac 在安装 Node.js 22、uv、Python 3.12 和项目依赖后，运行 `sh scripts/demo-postgres.sh --apple-silicon --insights` 可查看模拟案例。换成 `--load` 可核对并发写入、故障恢复与工作台数据。

已经有 v1 日志时，任选一个已安装的入口即可查看两种 SDK 的记录。

```sh
python -m seikotrace ui ./runs.jsonl
./node_modules/.bin/seikotrace ui ./runs.jsonl
```

打开终端输出的完整本机链接。按 `Ctrl+C` 结束。用 `--rates rates.json` 指定价格表。团队已有存储时，可以提供只读查询，先按时间筛选再返回明细。见[打开方式、接入示例和数据边界](docs/workbench.md)。

想先体验三个独立应用，在装好 Node.js 22.22.2 和 uv 的仓库根目录运行以下命令。

```sh
npm ci --ignore-scripts
npm run verify:workbench
sh scripts/demo-workbench.sh
```

想知道工具返回的内容有没有拖高费用，运行 `sh scripts/demo-workbench.sh optimization`。按[费用归因与优化验证](docs/optimization.md)查看十组配对运行，再检查一个省钱却答错的反例。

想在合并代码前拦住费用上涨，运行 `sh scripts/demo-workbench.sh check`。在「前后对比 → 多个案例」同时选中 `artifacts/optimization` 下的 `reverse.json`、`policy.json` 和 `code.json`，验证后查看超限规则、工具与代码行。见[代码定位和 CI 成本检查](docs/cost-check.md)。

## 选择服务端语言

| 服务 | 安装与验证 | 可以从这里入手 |
|---|---|---|
| Python 3.10+ | [Python SDK](python/README.md)，有 uv 时运行 `sh scripts/verify-python.sh` | [LangChain 构建体积诊断](examples/python/langchain-agent) 与 [LangGraph 异步工单分派](examples/python/langgraph-agent) |
| Node.js 22+ | 在仓库运行 `npm ci --ignore-scripts` 和 `npm run verify` | [TypeScript LangChain 服务](examples/langchain-service) |

Python 入口只需要 wheel 和应用已有的框架。希望检查两端互通时，在具备 Node.js、npm 和 uv 的环境运行 `npm ci --ignore-scripts` 与 `npm run verify:interop`。验证使用独立安装的 wheel、本机模拟模型与合成数据，检查双向 JSONL、成本、重复发送量和业务回归。不会发起付费请求。

## 先看一个实际问题

一个分析依赖体积的 Agent 读取了 161 项构建记录。工具只执行一次，模型的第 2、3 次请求却都带上了整份报告。给工具加缓存，依然会把同样多的数据传给模型。

```text
#1 · HTTP 200 · 首次 0     · 跨请求 0     · 同次重复 0
#2 · HTTP 200 · 首次 19057 · 跨请求 0     · 同次重复 0 · read_bundle
#3 · HTTP 200 · 首次 20    · 跨请求 19057 · 同次重复 0 · read_bundle、read_budget
```

这些数字是已匹配工具原文的 UTF-8 字节。最大字段 `modules` 的紧凑 JSON 值为 19,045 字节。示例把筛选放回业务工具，先交给模型最大增量及直接引用路径，间接依赖再查明细。直接依赖场景两次携带量合计从 38,114 降到 166 字节。过度裁剪的对照组虽然输入更少，却找不到间接依赖的来源。

[独立 LangChain 示例](examples/langchain-service/README.md) 使用真实框架、工具和 HTTP，模型决策、费用和 Token 由本地模拟服务生成。结果仅用于演示如何验证改动。

## 五分钟运行 Node.js 版

SDK 要求 Node.js 22+，示例用 Node.js 22.22.2。以下命令在 macOS 或 Linux 终端执行。首次安装需访问 npm 获取开发和示例依赖。

```sh
git clone https://github.com/yyy144250/seikotrace.git
cd seikotrace
npm ci --ignore-scripts
npm run verify
```

`verify` 先跑 SDK 测试，用 `npm pack` 打包，再把示例复制到独立临时目录，安装包、检查类型并运行服务。除了单次对照，脚本还会运行 21 次跨运行实验，退出后用安装包里的命令重新分析本地文件。无需模型账号。要单独运行服务或导出 JSON，请看[示例说明](examples/langchain-service/README.md)。

## 从多次运行中找到优先优化项

复用一个服务级 tracer，每次业务请求调用一次 `trace.run`。在同一应用、环境和操作范围内，按工具和显式采样字段汇总。每次运行各自核对原文，跨运行只合计数字。不会用永久指纹判断不同用户是否发了相同内容。

```js
import { createContextAnalyzer, contextRecord, createTracer, formatContext } from "seikotrace"

const history = createContextAnalyzer({operation: "diagnose"})
const trace = createTracer({
  app: "bundle-agent",
  toolFields: {read_bundle: ["modules"]},
  onRunEnd(report) { history.add(contextRecord(report)) }
})
// 在每个业务请求中用下文的 trace.run 接入工具、模型回调和发送函数。
const { lost } = await trace.flush()
if (lost) console.warn("已有采集失败，请核对样本覆盖", lost)
console.log(formatContext(history.summary()))
```

已有一批运行时可用 `analyzeContext(records, filter)`。筛选字段为 `app`、`environment`、`operation`、`from`、`until`，按运行开始时间筛选，毫秒时间戳范围左闭右开。跨应用、环境、操作的混合数据，重复运行编号和重复请求编号都会报错。结果包含 UTC 日汇总 `days`。超过 10 万次运行、100 万个模型请求编号、100 万个工具运行样本、4,096 个工具或 16,384 个工具字段组合时显式拒绝新增，长驻服务需按时间窗口切分。

| 看什么 | 怎么解释 |
| --- | --- |
| 可核对样本 | 已观察到发送，模型步骤成功，发送与返回计数相符，无本地缓存命中、HTTP 异常、截断或出站来源缺口。业务失败仍可拥有完整出站记录。 |
| `sentBytes` | 所有可匹配出站内容。包含异常请求，等于首次、跨请求、同次重复三部分之和。框架准备的内容单列。 |
| `reviewBytes` | 可核对样本中的跨请求携带与同次重复之和。优先排查量，不能当作可删除的字节或账单节省。 |
| `priority` | 同一工具在所选范围内累计重复至少 4,096 字节时提示优先检查。更小的重复保留在统计中，建议先观察。阈值只用于排查排序，不代表费用或质量标准。 |
| `reviewCompactBytes` | 已采样字段的紧凑 JSON 值大小乘以额外出现次数。可用于字段排序，和原文长度不一定相同。未采样不推算。 |
| `profile` | 按该工具在可核对运行中的重复量统计，包含零值。中位数与 P95 采用最近秩。仅一次出现标为单次，多次中峰值超过总量一半标为集中，其余至少 3 次且覆盖一半以上标为反复出现。 |

观察到的发送次数相符无法排除一个模型重试、另一个模型漏采且数量恰好抵消。只统计有来源证据的工具内容，不覆盖全部历史消息、系统提示或改写后的摘要。外部记录可通过 `parseContextRecord` 按事件重算六项来源计数，结构一致无法证明真实来源。

### 重启后继续分析

需要落盘时，在可信私有目录内显式创建一个 `createJournal(path)`，将 `journal.append` 传入 `onRunEnd`，或直接等待 `journal.append(report)`。两种方式选一种。只保存校验过的运行和工具流记录，不保存完整业务返回值、价格或建议。编号、静态标签和时间仍属于运行数据。结束前检查 `flush().lost`，缺失记录无法从文件自动恢复。

```sh
./node_modules/.bin/seikotrace context ./runs.jsonl --operation diagnose
./node_modules/.bin/seikotrace context ./runs.jsonl --from 2026-01-01 --until 2026-02-01 --json
```

命令使用 UTC 日期，结束日不包含在内。文件不存在按空记录处理。适配器限 POSIX 本地文件，单进程单实例写入，文件权限 0600，拒绝末级软链接和多硬链接。队列上限 64 条且合计 8 MiB，文件默认 64 MiB，可用 `maxBytes` 调整，单行最多 4 MiB。读取按开始时文件大小逐行校验，损坏报错，尾行缺少换行时拒绝继续追加。没有自动轮换、文件锁或断电持久化保证。可由应用自行管理分文件或接入自己的存储。

调用 `compareContext(before, after, rates)` 比较两组 `{caseId, record}`。只在配对完整、出站证据充足、无业务回退，且重复量、总携带量、总费用与每次成功成本均下降时返回 `observed`。单独的 `business` 字段保留计量结果。案例编号由业务分配，不能用请求时间猜测。完整接入见 [context.ts](examples/langchain-service/src/context.ts)。

`npm run benchmark` 会生成 1 万次独立模拟运行，预热后测量五轮内存 JSON 解析、校验、聚合与生成报告的耗时。结果排除了文件读取、网络、模型和生成样本的耗时。

## 接入现有服务

从本仓库执行 `npm ci --ignore-scripts` 和 `npm pack`。在自己的服务里安装生成的包。当前从源码打包，不依赖 npm 公共同名包。

```sh
npm install /absolute/path/to/seikotrace-0.1.0.tgz
```

下面的 `makeAgent` 是业务侧构造函数，需把收到的 fetch 传给实际发起请求的模型客户端。`checkAnswer` 是业务自己的成功判定。已创建的共享 Agent 可以只接回调，届时只观察框架准备的内容。要观察出站，请按次传递发送函数，不要把某次运行的回调或 fetch 存在全局。

```js
import { createTracer, formatReport, contextTimeline } from "seikotrace"

const model = { provider: "openai", model: "demo-mini" }
// 示例单价。替换为自己使用的模型与每百万 Token 的美元单价。
const rates = [{ ...model, input: 2, cached: 1, output: 4 }]
const trace = createTracer({
  app: "bundle-agent", environment: "staging", rates,
  toolFields: { read_bundle: ["modules"] }
})

async function diagnose(input) {
  const { value, report } = await trace.run("diagnose", async run => {
    const agent = makeAgent(run.fetch(globalThis.fetch))
    const answer = await agent.invoke(input, { callbacks: [run.langchain(model)] })
    run.setStatus(checkAnswer(answer) ? "ok" : "error")
    return answer
  })
  console.log(formatReport(report))
  const timeline = contextTimeline(report.flow)
  return { value, timeline }
}
```

可直接运行的实现见 [diagnose.ts](examples/langchain-service/src/diagnose.ts) 与 [agent.ts](examples/langchain-service/src/agent.ts)。示例用 LangChain JS 1.6.14 和 @langchain/core 1.5.7。已测本地 BaseChatModel、工具调用、框架缓存和官方 OpenAI 格式流转换器。尚未验证所有供应商客户端的传参方式。

### 自定义框架

用 `trace.step` 包住业务阶段，`trace.tool` 记录工具输入与结果，`trace.model` 记录模型用量与已组装的工具消息。每个模型调用只选择一种记录方式，同时手动记录并配置框架回调会重复计量。

```js
const { report } = await trace.run("diagnose", async run => {
  await trace.step("inspect", async () => {
    const item = { ref: "call-1", text: JSON.stringify({ modules: [1, 2] }) }
    await trace.tool("read_bundle", tool => {
      tool.input("{}")
      tool.output(item)
    })
    await trace.model("review", model, m => {
      m.context([item])
      // 替换为模型返回的计量。没有上报的可选项请省略。
      m.setUsage({ input: 100, cached: 40, output: 10 })
    })
  })
  run.setStatus("ok")
})
console.log(formatReport(report))
```

`run` 抛错时保留原异常。要收集包括失败在内的所有运行，设置 `createTracer({ app, onRunEnd })`。回调收到报告副本，异步处理，不含业务返回值。进程退出前调用 `await trace.flush()` 等待已排队回调。返回的 `lost` 记录累计回调失败或超过 64 个待处理回调的次数。直接使用 `exporter.onRunEnd` 时改由专用队列控制容量，另需检查 `exporter.stats()` 并在退出时等待 `exporter.close()`。SDK 不自动上传或持久化。

## 用业务结果验证优化

用固定业务案例分别运行改动前后两版，保留每次的 `report.run`。失败也要留。调用方负责固定输入、工具配置、限额和成功判定，使用不含隐私的案例编号，每次重复分配新的配对编号。

```js
import { compareRuns, formatComparison, summarize } from "seikotrace"

const result = compareRuns(
  [{ caseId: "indirect-1", run: before.run }],
  [{ caseId: "indirect-1", run: after.run }],
  rates
)
console.log(formatComparison(result))
console.table(summarize([before.run, after.run], rates).stages)
```

- 两组必须同应用、同环境、同操作、同一批案例。重复运行编号、重复请求编号和缺失配对会被拒绝。两边以同一价表重新计算。
- 缓存读取已含在输入中，推理已含在输出中。每次估算费用为 `((input - cached) × 普通输入价 + cached × 缓存价 + output × 输出价) / 1,000,000`。框架本地复用回复不再向供应商计费。暂不含缓存写入差价、阶梯折扣、独立工具服务及基础设施费用。
- 总费用包含失败和取消产生的调用。每次业务成功成本等于总费用除以成功次数。未知结果、计量缺失、覆盖不全、无成功、成功案例回退或模型构成变化会阻止节省结论。`costUsd` 是已计价小计，先检查 `coverage`。某个工具的字节数不能直接折算成费用。
- `savings` 为 `observed` 只说明这批案例中两个指标都下降。案例内容、业务质量与因果关系需另行验证。不会自动改写提示词、删除上下文、切换模型或发起额外请求。

## 分析边界与隐私

| 数据 | 含义 |
| --- | --- |
| `run.spans` | 一次业务运行内的模型、工具与步骤。时间均为毫秒。未标记的业务结果为 unknown。 |
| `flow.sources` | 成功返回的工具数据按调用标识与内容共同匹配。单独记录框架准备份数和出站份数，两者不能相加。 |
| `contextTimeline(flow)` | 按发起顺序列出有 HTTP 状态且可检查的请求。只对可匹配的工具内容区分首次出现、跨请求携带、同次重复。请求失败和重试也可出现。 |
| `insights` | 区分同参重复执行、错误重试风险、消息重复拼接和跨轮携带。额外携带达到 4,096 字节时提醒检查，仍需判断其业务价值。 |
| `metrics` | 模型用量、计价覆盖、每次成功成本、按模型和直属阶段的分组。缺失用量保留未知。 |

框架回调只能说明准备了什么。发送包装器只查看 Chat Completions 与 Responses 的已序列化 JSON 请求，不读取请求流、响应体、凭证或原始错误。HTTP 返回无法证明模型使用了这些内容。未接包装器时无法检查隐藏重试。已观察到的尝试数、HTTP 返回和逻辑模型调用无法核对时会降低费用覆盖。计数一致也不能证明逐条对应。没有跨并发请求按顺序猜测用量的逻辑。

每次运行使用临时密钥匹配原文，关闭时清除密钥与查找表。报告不输出指纹、正文或工具参数。工具结果改写、来源编号重复或未知时无法精确归因。字段统计默认关闭，显式允许的顶层 JSON 字段只输出名称与紧凑值大小。应用、环境、模型、工具、步骤名和案例编号会出现在报告中，请使用固定非敏感标签。不要在日志里打印 `value` 或业务请求。

单次运行上限为 256 个步骤、512 条上下文事件、每事件 256 份工具内容。单条内容上限 2 MiB，请求字符串上限 4 MiB。超限会留下采集缺口。字段最多配置 32 个工具，每个工具 32 个字段。外部 JSON 应先在传输层限制大小，再用 `parseRun` 校验版本、字段和步骤树。结构校验无法证明来源真实。

## 模块边界

- `tracer.ts` 和 `recorder.ts` 管理运行生命周期和并发隔离。新增框架可参照 `langchain.ts` 将事件映射给记录器。
- `flow.ts`、`fields.ts`、`transport.ts` 与 `timeline.ts` 分别处理来源匹配、字段统计、发送观察与时间线。
- `cost.ts`、`cohort.ts`、`compare.ts` 和 `insights.ts` 负责计价、去重、配对及建议。展示逻辑集中在 `format.ts`。

运行协议沿用 [SeikoGW 内部 SDK](https://github.com/yyy144250/seikogw/tree/608c302/packages/trace-sdk) 的基础字段，独立维护。MIT 许可。
