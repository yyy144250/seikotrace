# 持续采集与自动成本洞察

应用进程负责收集，数据保存在应用方。Python 与 Node 进程各自批量写入同一业务范围的 PostgreSQL。读者可在本机打开趋势页，也可以在定时任务里直接调用分析函数。两种方式都不需要 SeikoGW、托管采集器或模型密钥。

![同样运行 128 次时，后段平均输入增加，估算总额上升。由两个本机 Agent 的模拟数据生成](images/spend.png)

## 从可复现示例开始

在仓库根目录准备 Node.js 22.22.2、uv 和 Python 3.12。以下命令适用于 Apple 芯片 Mac。其它平台安装 PostgreSQL 17 并将 bin 加入 PATH 后去掉 `--apple-silicon`。首次运行可能联网安装依赖。

```sh
npm ci --ignore-scripts
sh scripts/demo-postgres.sh --apple-silicon --insights
```

打开终端最后打印的完整本机地址，选「24 小时」。查看「成本洞察」右侧的金额拆分，再点「查看后段峰值费用」，可以按模型、步骤查看选中时段。返回运行趋势会回到原按钮。按 Ctrl+C 停止查看并清理演示库。

演示在仓库外安装 npm 包与 wheel，运行两个独立 LangChain 应用，执行工具并发送回环或进程内模型请求。验证 640 条原始运行后，将两个任务各 128 条记录复制到另一临时库，调整开始时间，组成两个可对照的时段。计量、价格、模型和历史时间为模拟数据。两个任务本身不同，不能据此比较语言或框架性能。

| 指标 | 前段 | 后段 |
| --- | ---: | ---: |
| 运行次数 | 128 | 128 |
| 每次运行的模型调用 | 2 | 2 |
| 平均输入 Token / 调用 | 20 | 50 |
| 平均输出 Token / 调用 | 5 | 10 |
| 估算总费用（美元） | 0.01536 | 0.03584 |

## 把写库移到后台

先按 [PostgreSQL 接入](postgres.md) 建库、分配权限并创建固定业务范围的 store。大流量服务建议使用连接池，设置连接和语句超时。每个进程、租户、应用、环境和操作名分别创建导出器，不要让多个范围共用一个批次。导出器只接受受信任的业务记录。数据库地址、权限与租户从应用配置取得。

### TypeScript

```ts
import { createBatchExporter, createTracer } from "seikotrace"

// store 由 createPostgresStore(pool, scope) 创建
const exporter = createBatchExporter(store.appendMany, {
  maxRecords: 4096, maxBytes: 32 * 1024 * 1024,
  batchSize: 64, intervalMs: 500, maxRetries: 3, retryMs: 100,
})
const tracer = createTracer({
  app: "support", environment: "prod", onRunEnd: exporter.onRunEnd,
})

// 业务服务停止接收新请求并等待在途任务完成后执行
const { lost } = await tracer.flush()
const settled = await exporter.close(10000)
console.log({ lost, settled, ...exporter.stats() })
```

在服务启动时导入 SDK、初始化连接池。直接传入 `exporter.onRunEnd`，SDK 会同步校验、快照入队，把写入安排到后台。不要把回调包进异步函数，否则会走普通异步回调的 64 条限制。写入器显式绑定业务范围，不能依赖请求上下文选择租户。定时器不会阻止 Node 退出，退出前要显式等待。

### Python

```py
from seikotrace import BatchExporter, create_tracer

# 在每个 worker 启动后创建连接池、store 和导出器
exporter = BatchExporter(
    store.append_many, max_records=4096, max_bytes=32 * 1024 * 1024,
    batch_size=64, interval_ms=500, max_retries=3, retry_ms=100,
)
tracer = create_tracer(app="support", environment="prod", on_run_end=exporter.on_run_end)

# 业务请求全部结束后执行
settled = exporter.close(10_000)
print(tracer.lost, settled, exporter.stats())
```

Python 使用一个后台线程处理同步写入。连接工厂应在该线程内取连接。Gunicorn 等预加载场景不要在父进程建导出器，子进程不能继承工作线程。检测到跨进程使用时会拒绝，回调异常由 tracer 计入 lost。异步服务可在关闭钩子中用 `await asyncio.to_thread(exporter.close, 10_000)` 等待。

### 运行时关注哪些数字

每个导出器串行发送。默认容量 1,024 条、8 MiB 紧凑 JSON，包含正在写入和等待重试的数据，不代表进程内存上限。单条最多 4 MiB，默认批次最多 64 条、4 MiB 加方括号，数组分隔符也计入。达到数量或字节阈值、最老记录等待 1 秒或显式排空均会触发发送。应用线程仍承担记录校验和序列化开销。

| 指标 | 解读与操作 |
| --- | --- |
| tracer 的 lost | 追踪或回调自身失败。还要单看导出器的计数。 |
| accepted / pending / inFlight | 已接收、尚未处理完、其中在途。pending 长期接近上限时检查库延迟和批量大小。 |
| delivered | 写入端已确认的记录，含相同记录的重复确认。实际新增条数由数据库决定。 |
| retries / timeouts | 前者按批次重试计，后者按等待超时计。超时不会取消在途事务。 |
| archived | 已写入备用文件，待回放核对。原导出器计数不会随回放改变。 |
| failed | 未获得确认且未成功归档。回执丢失时数据库中可能已经有记录。 |
| overflow / invalid / rejectedClosed | 容量或大小超限、记录非法、关闭后提交。均未进入队列，需立即检查。 |

Python 使用蛇形字段，如 `in_flight` 和 `rejected_closed`。任一时刻 `accepted = pending + delivered + archived + failed`。建议定时获取 stats 快照，告警看增量，实例重启后重新计数。还要对照独立的业务请求量。看板只能看到已入库的运行，无法从步骤缺失数推算整条丢失量。

`flush` 等待调用前接受的记录处理完毕，允许后续提交。`close` 先停止接收再等待。返回 true 仍需核对 failed、archived 和拒绝计数。超时可再次等待，等排空后再关连接池。进程被强停、断电或队列过载仍可能丢记录。要求业务提交后一定可恢复的场景，建议在业务事务中先写持久化发件箱，后台再调用 appendMany 或 append_many。

## 短时故障与恢复

只对幂等的整批写入启用重试。默认额外尝试 3 次，间隔从 100 ms 开始翻倍，单次最多等待 60 秒。数据库锁超时、死锁、部分连接异常可重试。已知的认证失败、记录冲突、校验失败、取消和未知普通异常不会重试。驱动错误正文不参与判断。自定义写入端确认安全时可抛出 `RetryableExportError`。写入端要么整批确认，要么抛错，返回的整数表示新增数，0 可以表示全批重复。禁止把部分写入当作全批确认。

如需本地补录，在创建导出器时额外传入 TypeScript 的 `fallback: createJournal(path)` 或 Python 的 `fallback=Journal(path)`。仅在确认可重试的写入耗尽次数后归档。另有一种保护，Python 的 libpq 报告连接损坏却没有 SQLSTATE 时，无法确定是中断还是配置问题，直接尝试归档，不自动重复登录。其他永久错误、未入队记录不归档。

文件使用受信任的 POSIX 专用目录，权限 0700，文件 0600，每个进程和业务范围独立一份。默认上限 64 MiB，单行含换行最多 4 MiB。写满或归档失败计入 failed。文件含运行编号、模型标签等元数据，无自动轮换或断电保证。v1 记录不含租户，操作方必须在外部准确维护文件与租户的映射。

停止该文件的写入，排查故障后，用原租户、原范围的 store 执行 `await store.replay(createJournal(path))` 或 `store.replay(Journal(path))`。核对 records（读取）与 inserted（新增），确认入库后自行按保留策略处理文件。每批最多 256 条、32 MiB。回放不删除文件，后批失败不撤销前批，可在修复问题后从头重放。编号相同且内容一致时不会重复计费。编号冲突或混入其他范围会使该批失败。

## 不打开网页也能分析

定时任务按一次查询的相同范围和价表计算。以下 `rates` 是 [本地价表](workbench.md)，`store` 绑定单个业务范围。

```ts
import { analyzeSpend } from "seikotrace"
const until = Date.now()
const window = {from: until - 86400000, until, step: 3600000}
const insight = analyzeSpend(await store.summary({...window, rates}), window)
```

```py
from time import time_ns
from seikotrace import analyze_spend

end = time_ns() // 1_000_000
window = dict(start_ms=end - 86_400_000, end_ms=end, step_ms=3_600_000)
insight = analyze_spend(store.summary(**window, rates=rates), **window)
```

- 比较同一份汇总内相邻的等长时段。省略首尾不完整的 UTC 时间桶，完整桶为奇数时再省略最早一个。没有运行的时段也算时间。因此最近 24 小时的滚动查询通常比较前后各 11 小时。
- 每段需有至少 10 次业务运行和模型调用记录。样本不足返回 insufficient。缺少步骤、用量或计价返回 partial，reason 给出优先排查项，不推算费用差。evidenceFrom 可用于定位缺口或后段费用最高的时间桶。
- 总额变化达到 20% 标记 increase 或 decrease，其余为 stable。基线为零时只看金额，change 为空。每次运行均价包含失败、取消和未知结果，与每次成功的成本口径不同。
- 运行量影响 volumeUsd 等于运行次数差乘以前段均价。单次费用影响 unitUsd 等于总额差减去运行量影响。driver 标识绝对影响更大的项。总额明显上涨且均价也增加时，signal 优先提示每次运行调用数、每次调用输入或输出增加至少 20%，或完整报告的缓存读取占比下降至少 10 个百分点。
- 这些规则提供检查线索。应复核调用组合、失败率、业务难度、遗漏运行和价表。估算金额不能证明真实账单或节省。工作台在查询和刷新时计算，SDK 不常驻轮询，也不会主动发消息。

## 并发与故障验证

执行 `sh scripts/demo-postgres.sh --apple-silicon --load`。该命令完成后退出。三组证据独立核对。

1. 实际数据库锁超时、提交后模拟丢回执、套接字不可用、过载和新进程重复回放。验证每条 ID 及汇总。
2. 5 个 PostgreSQL 客户端各生成 2,000 条合成记录，写入同一个 5 分钟桶。每个写入器首批提交后模拟丢回执。逐条核对编号和汇总。输出的吞吐包含数据生成、排队与写入，不含连接与回读，不代表模型或真实应用吞吐。
3. 两个独立应用执行 512 次 TypeScript 和 128 次 Python LangChain 任务，按实际峰值记录并发。通过看板 HTTP 接口检查 640 个运行 ID、1,280 次模型调用、计量和估价，并比对两个 SDK 的成本洞察。
