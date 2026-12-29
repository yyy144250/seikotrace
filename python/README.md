# SeikoTrace Python SDK

Python 服务端本地统计 Agent 的用量、费用与工具结果携带量。核心包仅用标准库。LangChain、LangGraph 和 HTTPX 由应用按需安装，无需运行 Node.js、SeikoGW 或单独的采集进程。支持 Python 3.10+，两套示例使用 3.12。当前从源码安装或使用本地 wheel。

## 本机看板

安装本版 wheel 后，在应用的虚拟环境运行 `python -m seikotrace ui ./runs.jsonl`。打开终端打印的完整本机链接，退出用 `Ctrl+C`。可追加多个日志和 `--rates rates.json`。Python 包内置静态网页，直接读取 Python 和 TypeScript 的 v1 记录。

已有存储可用 `from seikotrace.ui import serve_workbench`，在独立查看进程的主线程调用 `serve_workbench(read)`。每次刷新在请求线程执行同步回调 `read(*, start_ms, end_ms, limit)`。回调从授权范围返回 v1 字典迭代器，按运行开始时间过滤，单位毫秒，左闭右开。使用传入的 10,001 条上限，超过 10,000 条时页面会提示缩小范围。工作台不会自行寻找业务数据库。见仓库 docs/workbench.md 和 examples/sqlite-workbench/example.py。

大规模历史可选用 `seikotrace.postgres.PostgresStore`。应用用 `on_run_end=store.append` 持续写入，独立只读进程用 `serve_workbench(store.read, summary=store.summary)` 查看趋势和单次详情。需另装 psycopg 3 并先执行迁移。见仓库 docs/postgres.md。

高并发应用可在每个 worker 启动后创建 `BatchExporter(store.append_many)`，用 `on_run_end=exporter.on_run_end` 接入。停机前先停止接收任务，等在途任务结束，再执行 `exporter.close(10_000)`，同时检查返回值、`tracer.lost` 和 `exporter.stats()`。内存队列有容量限制。可选本地归档供故障后手动回放。用 `analyze_spend` 可直接从同一份汇总分析费用变化。见仓库 docs/collection.md。

用 `diagnose_cost` 定位费用变化，用 `verify_optimization` 或 `python -m seikotrace verify` 验证同一批业务案例。见[费用归因、案例清单和回归示例](../docs/optimization.md)。

用 `locate_code` 把运行中的工具与字段映射到应用声明的代码位置。运行 `python -m seikotrace check` 或调用 `check_regression` 比较两版业务结果与费用。见[代码定位和 CI 成本检查](../docs/cost-check.md)。

## 先跑两套独立应用

在仓库根目录、macOS 或 Linux 上执行以下命令。需安装 uv，首次构建和安装框架依赖时需要包索引或已填充的缓存。

```sh
sh scripts/verify-python.sh
cat artifacts/python/langchain-agent.txt
cat artifacts/python/langgraph-agent.txt
```

脚本把每个应用复制到仓库外，分别创建虚拟环境，安装实际 wheel 和各自的依赖，再用空环境、临时 HOME 和 Python 隔离模式执行。模型是只监听回环随机端口的规则服务，框架、工具、异步图调度和 HTTP 都实际运行。固定演示费率和每四字节向上取整的模拟计量仅用来检验算法。

| 应用 | 首个工具两次携带的总量 | 正确的精简 | 过度裁剪 |
|---|---:|---|---|
| LangChain 构建诊断 | 16,156 → 128 B | 返回增量最大模块，保留负责人 | 少了 owner，无法指派 |
| LangGraph 工单分派 | 13,124 → 138 B | 先选最紧急工单，保留队列和地区 | 少了 region，无法选值班人 |

每个应用有 baseline、optimized、clipped 三次独立运行。生成的 *-cases.jsonl 含三条 v1 记录，*-report.json 含对照结果，*.txt 是可读报告。脚本会替换这些固定名称的演示文件，请将业务日志放在其他目录。

## 接入已有服务

在仓库根目录用应用自己的 Python 安装。应用已安装 langchain-core 或 httpx 时，直接安装核心包即可。也可用 `python -m pip install './python[langchain,httpx]'` 同时安装适配依赖。独立部署时把脚本生成的 wheel 复制到应用机器，在应用虚拟环境安装该文件即可。

```sh
python -m pip install ./python
```

下例可独立运行。演示手工记录已有服务中的步骤，使用静态标签和合成计量。

```python
from seikotrace import create_tracer, summarize

tracer = create_tracer(app="support", environment="dev")
with tracer.run("triage") as run:
    with run.step("search"):
        with run.tool("lookup") as tool:
            tool.input("demo query")
            tool.output("call-1", "demo result")
        with run.model("classify", provider="demo", model="mini") as model:
            model.context([("call-1", "demo result")])
            model.set_usage(input=120, cached=40, output=15)
    run.set_status("ok")  # 用应用自己的检查结果决定
rates = [dict(provider="demo", model="mini", input=2, cached=1, output=4)]
print(summarize([run.record["run"]], rates))
```

接入现有 LangChain Agent 时，在每次请求创建一个 run。只给根调用传一次回调，避免手工与回调重复记录同一调用。把下面的 agent、inputs 和 validate 换成已有业务对象。

```python
with tracer.run("triage") as run:
    handler = run.langchain(provider="demo", model="mini")
    answer = agent.invoke(inputs, config={"callbacks": [handler]})
    run.set_status("ok" if validate(answer) else "error")
record = run.record
```

LangGraph 异步图用同一上下文管理器，在内部调用 `await graph.ainvoke(inputs, config={"callbacks": [handler]})`。未提供业务结论时记录 unknown。未处理的异常或取消按原样抛出。传给 handler 的供应商和模型用作缺失时的默认标签，存在框架元数据时请检查实际记录的标签与价目表能否匹配。

### 核对哪些工具结果发了出去

框架回调只能观察模型准备接收的内容。若模型客户端允许注入 HTTPX，请把本轮的钩子传给该模型实际使用的客户端。单独创建一个闲置的客户端无法观测出站。以下两种构造分别放在同步和异步应用的 run 内。

```python
with httpx.Client(event_hooks=run.httpx_hooks()) as client:
    ...  # 将 client 交给本次模型调用
async with httpx.AsyncClient(event_hooks=run.httpx_hooks(asynchronous=True)) as client:
    ...  # 将 client 交给本次异步模型调用
```

- 回调和钩子按 run 绑定。避免跨请求复用绑定旧 run 的模型或客户端。已有 event_hooks 时按事件列表合并，保留应用原来的钩子。只接入目标线路。
- 支持 POST 路径以 /chat/completions、/responses 结尾的已缓冲 JSON。HTTP 返回后才计入 sent，非 2xx 也会单独计数。钩子不读取响应内容。未返回、流式请求体、混合媒体、工具引用缺失、改写后的结果均按证据不足处理。HTTP 成功不能证明业务成功。
- 相同工具调用引用和原文字节同时匹配才归属。重复量分为同一请求内多份副本与后续请求继续携带。原文仅在应用内临时处理，每次运行使用独立随机密钥匹配，日志不保留正文、外部工具引用、匹配摘要、HTTP 请求头或异常文本。工具名、模型名、应用名等标签会进入记录，只能传非敏感静态标签。
- 只在创建 tracer 时显式提供 `tool_fields={"lookup": ["rows"]}` 才观察所选顶层字段的紧凑 JSON 值字节。浮点数重新序列化可能因语言而异。字段大小不能直接换算成节约的 Token。
- 单轮最多 256 个 span、512 个事件，单个工具文本上限 2 MiB，HTTP 请求体上限 4 MiB。超限、重试或回调与请求数不一致时检查 dropped、unknown 和 coverage。只使用框架计量时，无法识别所有隐藏重试或缓存，建议关闭未标明命中的本地缓存再对照。明确命中时记零，存在零费用重放疑点时保留缺口。

## 保存、分析与核对回归

默认不落盘。以下用法要求可信 POSIX 私有目录。Journal 新建文件权限 0600，每行含换行最多 4 MiB，文件默认上限 64 MiB。单文件只用一个写入实例，多进程各自分文件。读取时使用起始长度，遇到残缺记录会拒绝。没有自动轮转。

```python
from seikotrace import Journal, analyze_context, compare_context

journal = Journal("triage.jsonl")
journal.append(record)
print(analyze_context(journal.read(), rates))
# 同一业务案例在修改前后各跑一次，用独立的 traceId
# print(compare_context(before, after, rates))
```

也可将同步函数 `on_run_end=journal.append` 传入 create_tracer，此时不要再次手工追加。导出失败不会改变业务结果，监控 tracer.lost。同步回调会占用当前线程，异步高流量服务可在退出 run 后把 record 交给自己的有界队列。

安装后可以直接复查演示文件。只分析实际业务时，请替换文件和费率，去掉 --rates 会保留未知费用。

```sh
cd artifacts/python
python -m seikotrace summary langgraph-agent-cases.jsonl --rates demo-rates.json
python -m seikotrace compare langgraph-agent-baseline.jsonl langgraph-agent-optimized.jsonl --rates demo-rates.json
python -m seikotrace compare langgraph-agent-baseline.jsonl langgraph-agent-clipped.jsonl --json
```

汇总按同一应用、环境和操作分组，跨运行只汇总数值。比较由调用者指定同一案例的两份单条日志，差值为改后减改前。模型占比变化、费用不完整、本地缓存或缺少出站证据会阻止收益判断。原先成功的业务退化为失败或取消时优先报告 regression。单次观察不能证明普遍收益。

费率用每百万 Token 的美元价格，输入、缓存读取、输出三个单价都要提供。cached 已计入 input，reasoning 已计入 output。缓存价格不同却未报告读取量时保留缺口。部分计价只表示已知小计，计价完整且业务结论已知才计算每次成功成本，失败调用的已知成本也计入分子。

## 协议与测试

TypeScript 和 Python 读写相同的 v1 JSONL，见仓库 contracts/。协议只记录原始测量与业务状态，分析结论和费用从本地费率重新计算。Python 的 compare_context 对照单个案例，TypeScript 另外支持多案例配对与历史趋势。命中本地缓存的运行不计入完整出站样本。工作台和 Python 对照会隐藏此类样本的差值，保留两侧原始计量。

从仓库根运行 `PYTHONPATH=python/src python -m unittest discover -s python/tests`。没有可选依赖时跳过对应框架测试。全量验证使用两个示例 requirements.txt 的依赖。跨语言验证另需 Node.js 22+，运行 `npm ci --ignore-scripts` 和 `npm run verify:interop`。
