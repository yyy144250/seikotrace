# SeikoTrace

在 Node.js 服务里查清 Agent 的工具结果去了哪些请求、哪些内容被反复携带，以及改动后完成一次业务的成本有没有下降。单个 ESM 包，运行时无第三方依赖。无需采集器、数据库、SeikoGW 或桌面应用。

## 先看一个实际问题

一个分析依赖体积的 Agent 读取了 161 项构建记录。工具只执行一次，模型的第 2、3 次请求却都带上了整份报告。给工具加缓存，依然会把同样多的数据传给模型。

```text
#1 · HTTP 200 · 首次 0     · 跨请求 0     · 同次重复 0
#2 · HTTP 200 · 首次 19057 · 跨请求 0     · 同次重复 0 · read_bundle
#3 · HTTP 200 · 首次 20    · 跨请求 19057 · 同次重复 0 · read_bundle、read_budget
```

这些数字是已匹配工具原文的 UTF-8 字节。最大字段 `modules` 的紧凑 JSON 值为 19,045 字节。示例把筛选放回业务工具，先交给模型最大增量及直接引用路径，间接依赖再查明细。直接依赖场景两次携带量合计从 38,114 降到 166 字节。过度裁剪的对照组虽然输入更少，却找不到间接依赖的来源。

[独立 LangChain 示例](examples/langchain-service/README.md) 使用真实框架、工具和 HTTP，模型决策、费用和 Token 由本地模拟服务生成。结果仅用于演示如何验证改动。

## 五分钟运行

SDK 要求 Node.js 22+，示例用 Node.js 22.22.2。以下命令在 macOS 或 Linux 终端执行。首次安装需访问 npm 获取开发和示例依赖。

```sh
git clone https://github.com/yyy144250/seikotrace.git
cd seikotrace
npm ci --ignore-scripts
npm run verify
```

`verify` 先跑 SDK 测试，再用 `npm pack` 打出安装包，把示例复制到独立临时目录，安装包、检查类型并运行服务。对照命令启动回环端口，发出 7 次诊断请求后关闭。无需模型账号。要单独运行服务或导出 JSON，请看[示例说明](examples/langchain-service/README.md)。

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

`run` 抛错时保留原异常。要收集包括失败在内的所有运行，设置 `createTracer({ app, onRunEnd })`。回调收到报告副本，异步处理，不含业务返回值。进程退出前调用 `await trace.flush()` 等待已排队回调。返回的 `lost` 记录累计回调失败或超过 64 个待处理回调的次数。SDK 不自动上传或持久化。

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
