# SeikoTrace 本地工作台

每次 Agent 完成一次业务运行，SDK 把这次运行的模型调用、工具步骤、结果和已观察到的用量整理成一条 v1 记录。一次运行可以调用模型多次。应用选择保存位置，查看数据时再启动工作台。关闭网页和查看进程后，应用可以继续写入。

| 数据在哪里 | 怎样打开 | 适合的场景 |
| --- | --- | --- |
| 开发机或单机服务的私有 JSONL | 用一个 SDK 的 ui 命令读取一份或多份文件 | 本机调试、导出的日志、少量进程 |
| 应用方的数据库 | 独立查看进程向工作台传入只读查询 | 按需排查线上任务，复用团队已有数据库 |
| 应用方的 PostgreSQL | [服务端预聚合与趋势](postgres.md)，按时段点开明细 | 多进程持续写入，团队负责存储、授权与保留策略 |

工作台提供前端与本机 HTTP 服务。明细从指定来源读到查看进程，校验后在页面内分析。配置 summary 回调后，趋势由服务端先汇总。浏览器只向这个回环服务发请求。无需向 SeikoTrace 上传，不需要 SeikoGW 账号。

## 五分钟体验

在仓库根目录按 [README](../README.md) 运行 `npm run verify:workbench`，需要 Node.js 22.22.2、uv 和获取示例依赖的网络或缓存。脚本打包、独立安装并运行 TypeScript LangChain、Python LangChain 和 Python LangGraph，验证后在 `artifacts/workbench` 生成三份演示日志和价格表。它会更新固定名称的演示文件，真实数据请保存在别处。所有模型回复、Token 和单价都是模拟值。

```sh
sh scripts/demo-workbench.sh
```

打开打印的完整 URL，保留 # 后的临时口令。不要转发或放入截图、工单、访问日志。终端按 Ctrl+C 后旧链接失效，重开使用新链接。关闭页面不会结束终端服务。

1. 顶部切换应用、环境和操作。三个应用有 21、3、3 次运行。故意保留了失败的业务用例。
2. 在“运行概览”点柱子，或到“运行记录”搜索工具、模型、步骤或编号。点记录看调用时间线。Esc 返回。
3. 在“上下文”选择 read_bundle。框架准备了多少内容、HTTP 实际匹配了多少、跨请求携带和同次重复各占多少，分开显示。点击样本可以查看逐次请求。字节数不等于 Token 或可删除的费用。
4. 在“费用分析”切换模型、步骤和时间。每次成功成本包括失败尝试。缺价格或缺少必要计量时保留未知，费用由当前价表估算。
5. 在“前后对比”用验证脚本最后打印的 baseline 与 optimized 短编号选同一个案例，接着把后者换为 clipped。第二组业务退化，不能凭低费用宣布优化有效。生产数据需要由调用方确认输入与验收条件相同。

右上角可手动刷新或开启每 15 秒刷新。查看详情、对比、编辑输入、页面隐藏时自动刷新暂停。遇到不完整的尾行或查询失败，页面提示异常且保留上次成功结果。

想检查一项改动会不会超出预算，运行 `sh scripts/demo-workbench.sh check`。按[代码定位与 CI 成本检查](cost-check.md)选择案例、策略和代码清单。

想直接核对改动效果，运行 `sh scripts/demo-workbench.sh optimization`，按[费用归因与优化验证](optimization.md)在「费用分析」定位重复字段，再到「前后对比」导入案例清单。

## 已有应用写文件

默认只在内存分析。需要留存时为每个写进程选择独立的私有文件，目录由应用方创建和控制。以下接法假设已有框架回调和业务运行，完整例子在 [TypeScript](../examples/langchain-service) 与 [Python](../python/README.md)。

```ts
import { createJournal, createTracer } from "seikotrace"

const journal = createJournal("./worker-a.jsonl")
const tracer = createTracer({ app: "support", environment: "dev", onRunEnd: journal.append })
// 继续用 tracer.run 包裹每次业务请求。关闭服务前 await tracer.flush() 并检查 lost。
```

```py
from seikotrace import Journal, create_tracer

journal = Journal("./worker-b.jsonl")
tracer = create_tracer(app="support", environment="dev", on_run_end=journal.append)
# 每次业务运行结束后同步写入。检查 tracer.lost，繁忙的异步服务可接应用自己的有界队列。
```

两个入口任选一个。无需同时安装两种 SDK。使用当前仓库构建的版本。

```sh
python -m seikotrace ui ./worker-a.jsonl ./worker-b.jsonl --rates ./rates.json
./node_modules/.bin/seikotrace ui ./worker-a.jsonl ./worker-b.jsonl --rates ./rates.json
```

省略文件名时读当前目录的 seikotrace.jsonl。单个文件还没创建时显示空状态。多文件缺一份会报错。价格表可省略，每行单价单位为美元 / 百万 Token。下例是演示价格。

```json
[{"provider":"demo","model":"mini","input":2,"cached":1,"output":4}]
```

仅支持可信的 POSIX 私有日志，建议目录 0700、文件 0600。单行上限 4 MiB。一次最多 16 个文件，每份和合计的有效记录分别受 32 MiB 读取上限约束，最多 10,000 次运行，价表最多 1 MiB。重复的运行或模型请求编号会被拒绝。文件模式先读指定文件再筛选时间，建议按时间切分。工作台不自动轮换、清理或备份数据。

## 直接读自己的数据库

示例以 SQLite 演示读写分离。先生成上面的演示日志，再运行以下命令。脚本用已有 Python 3.10+ 或 uv 管理的本机解释器。它把示例数据放入 `artifacts/workbench/private/demo.db`。重复导入同一批编号不重复计数，重新生成的独立运行会累加。查询最近 24 小时，旧日志可切换 7 天或 30 天，超出范围时仍可回到文件模式查看。

```sh
sh scripts/demo-workbench.sh sqlite
```

- [Python Store](../examples/sqlite-workbench/example.py) 演示如何把 `store.append` 传给 `on_run_end`，并在另一个进程通过 `serve_workbench(store.read)` 读库。示例命令的 seed 负责写入，ui 只读。
- [Node.js 读取示例](../examples/sqlite-workbench/read.mjs) 只用同一张表和只读连接。在独立项目安装本地 tgz，复制示例后运行 `node read.mjs DB RATES`，替换两个文件路径。示例使用 Node.js 22.22.2 的实验性 node:sqlite。核心 SDK 不依赖 SQLite。

已有数据库时保留原驱动。下列片段中的 queryRuns 和 query_runs 由应用实现。每次查询先在服务端限制租户、应用和操作的可见范围，再按开始时间取数。**页面中的应用切换只能筛选已下载的记录，不能承担权限隔离。**

```ts
import { startWorkbench } from "seikotrace/ui"

const { url, server } = await startWorkbench({
  read: ({ from, until, limit }) => queryRuns({ from, until, limit }),
})
// 在私有交互终端展示 url。使用 server.close() 停止。
```

```py
from seikotrace.ui import serve_workbench

def read(*, start_ms, end_ms, limit):
    yield from query_runs(start_ms=start_ms, end_ms=end_ms, limit=limit)

serve_workbench(read)
```

接口接收解码后的 [v1 记录](../contracts/README.md)，不要把包含业务返回值的整份对象传给页面。TypeScript 写入侧用 `contextRecord(report)`，Python 的回调已收到记录。数据库只存摘要证据，仍需保护编号、名称、用量和时间。旧表只有 Token 总数时，无法补出历史工具链。

查询窗口固定为最近 1 小时、24 小时、7 天或 30 天。以查看服务的时钟为准，Unix 毫秒，左闭右开。将 limit 原样传给数据库，最多取 10,001 条以检测溢出。请勿预先裁到 10,000 或只读第一页，否则工作台无法发现缺行。SQL 使用参数绑定，同时加上业务方的权限条件。

```sql
SELECT record FROM seikotrace_runs
WHERE started_at >= ? AND started_at < ?
ORDER BY started_at, trace_id LIMIT ?
```

TypeScript 支持同步或异步迭代，Python 在请求线程执行同步回调。每次查询单独获取连接并在结束、异常和提前退出时释放。设置数据库查询超时。应用端负责重试、幂等、保留期限和监测丢失。示例的 2 秒仅限制 SQLite 锁等待。

仅提供 read 时查询超限会整批拒绝。需要分析大范围历史时，可使用 [PostgreSQL 适配器](postgres.md)，也可按下述协议实现自有汇总。

## 自有汇总服务

传入 summary 与 read 两个回调，必须在服务端限制到同一个已授权的租户、应用、环境和操作。Node 的 summary 收到 `{from,until,step,rates}`，Python 收到关键字参数 `start_ms, end_ms, step_ms, rates`。时间均为 Unix 毫秒，step 是分段宽度。1 小时、24 小时、7 天、30 天窗口分别使用 5 分钟、1 小时、1 小时和 1 天。按 UTC 对齐，第一段和最后一段裁到实际边界。

返回 `{scope:{app,environment,name},buckets:[...]}`。只返回非空段，按开始时间升序，不重叠。每段包含以下字段。

- `from, until` 为含起点、不含终点的时间范围。
- `runs` 是业务运行数，等于 `ok, error, canceled, unknown` 之和。
- `modelCalls, metered, priced` 是模型调用数、有用量的调用数、能按当前价表计价的调用数。
- `input, output, cached, cacheReports` 是已报告输入、输出、缓存输入和有缓存拆分的调用数。缓存是输入的一部分。
- `dropped` 是未记录的步骤数。计数均为非负安全整数。
- `costUsd` 是已计价部分的美元估算，没有可计价调用时返回 null。

工作台把结果包装为 v2 汇总。「运行趋势」会自动[对照前后两段费用](collection.md)，可点开峰值或证据缺失的时段。点击时按所选时段调用 read，结果仍用 v1 明细。每个查询独立执行，迟到记录和价表变化可能影响结果。

## 查看远端服务

可将应用授权导出的 JSONL 安全复制到本机。另一种方式是让查看进程在服务机器上启动，保留 127.0.0.1 监听。以下两条命令分别在服务机和自己的电脑执行，替换主机名。若端口已占用，请两边同时换成相同的空闲端口。

```sh
python -m seikotrace ui ./runs.jsonl --port 4318
ssh -N -L 127.0.0.1:4318:127.0.0.1:4318 user@server
```

只在自己的电脑打开服务机终端打印的链接。服务校验 Host、Origin 和临时口令，使用动态端口或固定端口都只监听回环地址。不要向公网暴露此服务。多人看板需另行提供受控访问、身份、授权、审计和资源限额。

## 维护

两个安装包共用 python/src/seikotrace/web 下的页面与分析模块。修改共享的 TypeScript 分析算法后运行 `npm run build:engine` 同步静态模块，`npm run build` 检查构建结果并复制到 dist/web。验证用 `npm test`、Python unittest 和 `npm run verify:workbench`。独立应用验证包括两种安装包、双向日志、按时段统计、同案例对比、数据库追加与超限拒绝。
