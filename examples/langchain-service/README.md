# LangChain 依赖体积诊断服务

示例用真实的 LangChain `createAgent`、`tool` 和本机 HTTP 请求，解释为什么工具只执行一次，结果却会多次计入模型输入。构建报告、模型决策、Token 和费率均为本地模拟，无需账户、API Key 或数据库。示例只允许预设的测试数据。

## 运行

使用 Node.js 22.22.2。先在 SeikoTrace SDK 目录运行 `npm ci` 和 `npm pack`。再到示例目录，替换第二行的压缩包绝对路径。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm install --no-save --ignore-scripts --no-audit --no-fund /absolute/path/seikotrace-VERSION.tgz
npm run typecheck
npm test
npm run compare
npm run --silent compare -- --json > comparison.json
```

应用依赖由锁文件固定。本地 SDK 单独安装，每次重新执行 `npm ci` 后需再安装。对照脚本会自行启动服务、发送七次 POST、核对业务结果和收件记录，最后关闭服务。测试还覆盖九组并发请求、无效输入和报告脱敏。JSON 里的 `summary` 统计三对业务案例，`regression` 单列过度裁剪的反例，`samples` 保存七次实验的结构化报告与接收记录。只统计白名单 `read_bundle.modules` 的字段大小。

若想单独查看完整响应，运行 `npm start`，把下方的 `PORT` 替换为终端打印的端口号。按 Ctrl+C 停止服务。服务与模型都只监听 `127.0.0.1` 的随机端口。

```sh
curl -i http://127.0.0.1:PORT/diagnose \
  -H 'Content-Type: application/json' \
  -d '{"mode":"optimized","scenario":"transitive"}'
```

`POST /diagnose` 只接收 `mode` 和 `scenario`，请求体上限 1024 字节。成功返回 200。证据不足时返回 422，运行状态标记为 `error`，已发生的调用照常计费。业务结果放在 `outcome`，SDK 报告放在 `report`，本机模型独立记录的每轮计数放在 `received`。报告不包含提示词、工具参数、原文、外部工具调用 ID 或诊断正文。

## 多次运行对照

安装依赖后，在这个示例目录执行以下命令。默认只输出到终端，保存时请选择一个尚不存在的目录。

```sh
npm run context
npm run --silent context -- --json --save artifacts
./node_modules/.bin/seikotrace context artifacts/baseline.jsonl
./node_modules/.bin/seikotrace context artifacts/optimized.jsonl --json
```

`traffic.ts` 按每组最多三条并发发出请求。直接依赖、间接依赖、来源缺失各重复三轮。每轮都运行原始、按需补查两种策略，另用间接依赖运行一次过度裁剪。每次运行有独立的业务断言和模拟接收记录。固定样例的多轮重复用于检查采集一致性，不能据此预测生产分布。

| 策略 | 业务成功 | 模型请求 | 匹配的工具字节 | 重复字节 |
| --- | --- | --- | --- | --- |
| 原始 | 6/9 | 27 | 343,068 | 171,444 |
| 按需补查 | 6/9 | 33 | 2,169 | 1,185 |
| 过度裁剪，仅间接依赖 | 0/3 | 9 | 474 | 207 |

报告的 `comparison` 对照前两组，`regression` 将最后一组与相同的三条间接依赖基线配对。补查后仍有 1,185 字节重复，其中 1,065 来自 read_bundle，120 来自 read_budget。检查这一项的业务价值后再决定是否继续缩减。

## 费用上涨后如何验证改动

在示例目录运行一次独立实验。保存时使用新目录。

```sh
mkdir -p artifacts
npm run optimization -- --save artifacts/optimization
./node_modules/.bin/seikotrace ui artifacts/optimization/runs.jsonl --rates artifacts/optimization/rates.json --demo
```

`src/optimization.ts` 先运行 10 次按需补查，再运行 10 次全量清单，最后运行一次过度裁剪。前两组都包括直接和间接依赖各五次。业务断言逐次核对依赖、引入路径和超出预算的字节数。打开 `artifacts/optimization/report.json` 可以从三个角度查看这批模拟数据。

1. `diagnosis` 调用 `diagnoseCost` 模拟切回全量清单时的费用上涨。运行量没变，单次平均多花 0.021187 美元。普通输入费用上升，输出费用部分抵消了升幅。检查 `read_bundle.modules` 的跨轮重复。工具字节只能帮助定位，不能直接折算成美元。
2. `verification` 按业务案例编号配对，取自 `checkRegression` 返回的同名字段，展示从全量清单改为按需补查的结果。两组都成功 10 次，总费用从 0.22696 降到 0.01509 美元，重复字节从 190,600 降到 1,195。结论限于这批固定样例。
3. `regression` 单独对照 `transitive-1`。过度裁剪后费用虽然更低，业务却无法追溯间接依赖，返回 422。

`cases.json` 为每个 `caseId` 分别列出 `baseline`、`optimized` 和可选的 `clipped` 运行 ID。可以按同一行的 ID 在界面中手选前后运行。请将这份映射留在本机。日志 `runs.jsonl` 仅包含本次 21 条采集记录，不写入业务案例编号。

### 从费用线索找到源码

加上 `--save` 后，`src/code-map.ts` 读取当前示例的 `src/bundle.ts` 和 `src/agent.ts`，按行内 `// @seikotrace` 标记生成 `code.json`。缺失或重复的标记会使构建失败。文件只记录应用、环境、操作名、这批 21 个运行 ID、版本与定位信息，不保存源码。默认版本是 `workspace`。若运行的是干净检出的提交，可给优化命令设置 `SEIKOTRACE_REVISION` 为该提交的完整小写 SHA。修改源码后请重新生成。

在示例目录运行以下命令，查看 SDK 在日志里匹配到的工具、字段和步骤。路径相对于示例目录。先找 `read_bundle.modules` 的输出行，再看同文件的 `selectModules` 如何选择清单。模型请求可追到 `LocalChatModel._generate`。没有映射的框架步骤会列在 `missing`。

```sh
node --input-type=module <<'NODE'
import { readFileSync } from "node:fs";
import { createJournal, locateCode } from "seikotrace";
const dir = "artifacts/optimization/";
const records = [];
for await (const record of createJournal(dir + "runs.jsonl").read()) records.push(record);
console.log(locateCode(records, readFileSync(dir + "code.json", "utf8")));
NODE
```

### 在 CI 中检查费用和业务回退

`src/optimization.ts` 在运行前约定 10 个业务案例，把规则保存到 `policy.json`。总费用、每次成功成本、输入 Token 和重复字节的涨幅上限都是 500 个基点（5%），单个案例的费用涨幅上限是 1,000 个基点（10%）。涨幅恰好等于上限时通过。用 `checkRegression(before, after, rates, policy)` 重算，查看 `status` 和 `violations`。样本缺失时不能把 `inconclusive` 当作通过。

| 本地模拟 | 日志和案例清单 | 策略 | 预期结果 |
| --- | --- | --- | --- |
| 全量改为按需补查 | `paired.jsonl` 与 `pairs.json` | `policy.json` | `pass` |
| 对调前后两列，切回全量 | `paired.jsonl` 与 `reverse.json` | `policy.json` | `fail`，总费用等指标超限 |
| 仅对照过度裁剪的 `clipped` 列 | `runs.jsonl` 与 `cases.json` | `single-policy.json` | `fail`，`transitive-1` 由成功变为失败 |

`paired.jsonl` 只保留前两组的 20 条运行记录。最后一组使用完整日志和专用单例策略，避免将过度裁剪混入 10 对成功样本。

### 用命令行重算

```sh
demo=artifacts/optimization
./node_modules/.bin/seikotrace verify "$demo/runs.jsonl" --cases "$demo/cases.json" --rates "$demo/rates.json" --goal context
./node_modules/.bin/seikotrace verify "$demo/runs.jsonl" --cases "$demo/cases.json" --rates "$demo/rates.json" --goal context --candidate clipped --json
```

默认将 `baseline` 与 `optimized` 配对。第二条命令只比较含 `clipped` 的案例。省略 `--goal` 时只验证费用与业务结果。清单须含 1 至 500 个不同的非敏感案例编号，所有列引用的运行都必须存在、唯一且来自同一应用、环境和业务操作。命令只选取清单列出的案例。

可以连续列出最多 16 个非空日志，合计上限 32 MiB、10,000 条记录。清单和价格表各不超过 1 MiB。所有文件均须归当前用户所有，禁止组和其他用户访问，不接受软链接或多重硬链接。命令会完整验证输入再输出报告。业务回退是有效的验证结果，自动化检查请读取 JSON 中的 `verdict`。

## 沿着一次请求查证

1. 从 `src/server.ts` 进入 `src/diagnose.ts`。每次请求创建独立的模型监听端口和一次 `tracer.run`。用 `run.langchain(model)` 记录回调，用 `run.fetch(globalThis.fetch)` 观察模型 HTTP 请求，最后根据业务结果调用 `run.setStatus`，并在 `finally` 关闭模型端口。
2. `src/agent.ts` 把 LangChain 消息转成含 `tool_call_id` 的 Chat Completions 请求。`src/simulator.ts` 只读收到的消息。第一轮请求 `read_bundle`，第二轮请求 `read_budget`，第三轮找出增长最大的依赖、计算超出 50,000 字节预算的部分并检查引入路径。存在补查入口时，再调用 `read_importers` 取回该依赖的路径。
3. `src/bundle.ts` 控制工具返回内容。`baseline` 在 JSON 对象的 `modules` 字段里返回全部 161 项。`optimized` 在本地选出增长最大的一项，保留直接引入的路径，遇到间接依赖才让模型补查详情。`clipped` 删除补查入口，用于展示裁剪过多的后果。
4. 在 `report.run.spans` 找到唯一的 `read_bundle`，用其 `id` 匹配 `report.flow.sources[].toolId`。对照 `preparedCopies`、`sentCopies` 与 `received[].tools` 中该工具出现的次数。前两者分别来自模型回调与发送端，最后一项来自接收端。三个位置观察的是同一批数据，不能相加。基线报告里的 `repeated_context` 提醒检查工具结果跨轮重复携带，本例中没有重复执行同一工具。

## 如何看对照结果

| 场景 | 策略 | 模型 / 工具次数 | read_bundle 字节 × 送达次数 | 模拟输入 / 输出 Token | 模拟美元 | 业务结果 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| direct | baseline | 3 / 2 | 19,057 × 2 | 11,080 / 132 | 0.022688 | app → pdf-reader |
| direct | optimized | 3 / 2 | 83 × 2 | 314 / 132 | 0.001156 | app → pdf-reader |
| transitive | baseline | 3 / 2 | 19,063 × 2 | 11,084 / 134 | 0.022704 | app → charts → geo-data |
| transitive | optimized | 4 / 3 | 68 × 3 | 557 / 187 | 0.001862 | app → charts → geo-data |
| transitive | clipped | 3 / 2 | 69 × 2 | 304 / 108 | 0.001040 | 裁剪后无法追溯 |
| missing | baseline | 3 / 2 | 19,028 × 2 | 11,064 / 108 | 0.022560 | 原始路径缺失 |
| missing | optimized | 4 / 3 | 68 × 3 | 550 / 161 | 0.001744 | 原始路径缺失 |

`direct` 中，工具只读一次，后续两轮都带上了相同结果。两次送达的内容合计从 38,114 字节降到 166 字节，模拟成本降低 94.90%。`transitive` 中，多跑一轮补查仍能降低 91.80% 的模拟成本。对照脚本只为最终成功且完整业务结果一致的前后两组计算节省比例。过度裁剪或原始证据不足时都要单独看失败原因。

`metering: "simulated"` 表示教学计量。每轮把请求的 `messages` 数组和返回的助手消息分别序列化成 JSON，分别按 UTF-8 字节数除以 4 向上取整，作为本轮输入和输出 Token。`cached` 显式为 0。模拟模型通过 `usage` 返回数字，适配器写入 `AIMessage.usage_metadata`。每百万单位输入、缓存输入、输出分别按 2、1、4 美元计算。`openai/demo-mini` 只是费率匹配标签。工具字节数按内容原文统计，整轮 Token 还包含消息结构、历史和 JSON 转义。这里没有外部模型调用、真实账单或生产流量，比例只适用于这些固定样例。
