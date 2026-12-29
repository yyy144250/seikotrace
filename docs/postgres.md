# 在应用方的 PostgreSQL 上查看 Agent 趋势

多台业务服务器可以共用一个数据库。每次运行结束后，由应用把 SDK 生成的 v1 记录写入该库。查看进程按需在本机启动，首屏只查业务量、失败、用量和费用汇总。点一个时段再读取该段的运行记录，继续看工具调用、上下文、成本和前后对比。停掉查看进程不会影响应用写入。

![工作台展示本机生成的一百万次模拟运行，单价和计量都是测试值](images/postgres.png)

## 先试一次

在仓库根目录使用 Node.js 22.22.2、npm、uv、Python 3.12 和 PostgreSQL 17。初次安装需要联网获取依赖。临时实例只监听私有目录里的 Unix 套接字。退出会清理本次演示数据库。无需模型凭证。

```sh
npm ci --ignore-scripts
sh scripts/demo-postgres.sh
```

- Apple 芯片的 Mac 没装 PostgreSQL 时，在脚本名后加 `--apple-silicon`。此选项会从 npm 把固定版本的数据库二进制下载到临时目录。其他平台请将 PostgreSQL 17 的 initdb 与 pg_ctl 加到 PATH。
- 默认演示从源码打包两个 SDK，在仓库外独立安装 [Python](../examples/postgres-agent/agent.py) 和 [TypeScript](../examples/postgres-agent/agent.ts) 两个 LangChain 应用。它们共用一次性测试库和业务范围。模型响应与用量是模拟的。框架、工具、SDK、数据库及工作台实际运行。
- 打开终端最后打印的完整本机链接，点有数据的柱子。应有 4 次业务运行、3 次成功、1 次失败。8 次模型调用中 6 次报告用量。跨整点时点相邻两个时段查看。按 Ctrl+C 退出。链接仅供当前查看者使用。
- 加 `--check` 只做集成验证并退出。加 `--benchmark` 运行百万条压测后退出。加 `--million` 跑完压测保留交互看板，切换到“30 天”，点某一天，超过明细上限时再选择 5 分钟。大样例建议预留 5 GiB 磁盘空间。若同时使用平台选项，请放在最前面。

高并发接入请先看[持续采集与成本洞察](collection.md)。`--insights` 启动两段费用对照示例，`--load` 运行并发、归档与故障恢复测试后退出。

## 接入已有服务

在尚未创建 seikotrace schema 的数据库中，用迁移账号执行一次 [postgres.sql](../python/src/seikotrace/postgres.sql)。例如在仓库根目录执行下面的命令。通过正常的 PostgreSQL 配置选好应用数据库，先在测试库验证。安装不会接管团队已有的业务表。

```sh
psql -X --single-transaction -v ON_ERROR_STOP=1 -f python/src/seikotrace/postgres.sql
```

同一份 SQL 随 npm 包和 wheel 提供。通过 `postgresMigrationPath` 或 `POSTGRES_SQL` 取得路径。SDK 不自动建表，不运行迁移。当前是一次性 v1 初始化，重复安装会报错。已存在同名 schema 时请先检查版本及所有权，不要删除现有数据。

### Python

在应用虚拟环境安装本版 wheel 和 psycopg 3。调用方可改用已有连接池的 connection 方法。连接使用默认元组行与 JSON 解码。一个 store 绑定一个租户、应用、环境、业务操作。

```py
import psycopg
from seikotrace import create_tracer
from seikotrace.postgres import PostgresStore

store = PostgresStore(
    lambda: psycopg.connect(connect_timeout=3, options="-c statement_timeout=5000"),
    tenant="team", app="support", environment="prod", name="answer",
)
tracer = create_tracer(app="support", environment="prod", on_run_end=store.append)
# 在 tracer.run("answer") 内运行原有业务，照常接入框架回调。检查 tracer.lost。
```

单独启动查看进程，使用只读连接按同样的范围构造 store。可以省略 rates。

```py
from seikotrace.ui import serve_workbench
serve_workbench(store.read, summary=store.summary, rates="rates.json")
```

### TypeScript

在应用安装本版 tgz 和 pg 8。业务端和查看进程分别构造自己的连接池。

```ts
import pg from "pg"
import { createTracer } from "seikotrace"
import { createPostgresStore } from "seikotrace/postgres"

const pool = new pg.Pool({connectionTimeoutMillis: 3000, statement_timeout: 5000})
const store = createPostgresStore(pool, {
  tenant: "team", app: "support", environment: "prod", name: "answer",
})
const tracer = createTracer({app: "support", environment: "prod", onRunEnd: store.onRunEnd})
// 用 tracer.run("answer", ...) 包裹业务。服务关闭时 await tracer.flush() 并检查 lost，再 await pool.end()。
```

单独启动查看进程，使用只读连接池，按相同范围构造 store。应用负责关闭 server 和连接池。

```ts
import { startWorkbench } from "seikotrace/ui"
const {url, server} = await startWorkbench({
  read: store.read, summary: store.summary, rates: "rates.json",
})
// 在私有终端显示 url。勿发送至共享日志。
```

上面的直接写入模式下，Python 回调同步写入。Node 同时最多处理 64 个未结束的回调，超出的记录会被跳过并计入 lost。看板只统计已到达数据库的运行，步骤丢失数 dropped 不含整条丢失。大流量任务可开启 SDK 的批量导出器，也可把校验后的 v1 记录放入应用已有的可靠队列，按上述范围分组，用 `append_many` 或 `appendMany` 批量写入。TypeScript 用 `contextRecord(report)` 提取记录。每批最多 256 条、32 MiB，单条最多 4 MiB。重试请保留原始编号。使用外部队列时由应用负责退避、容量、告警和丢失处理。

## 为什么可以查得快

1. 同租户内，运行编号相同且数据相同的重发不计数。相同编号对应不同内容，或同一请求编号被归给两条运行，整批回滚。跨租户编号独立。
2. 新插入的行在同一事务内更新 5 分钟计数。业务运行单独计数。模型调用按供应商、模型和计量完整性分别累计，避免一个多模型任务被算成多次业务运行。迟到事件归入原开始时间。
3. 查询条件使用 UTC Unix 毫秒，含起点、不含终点。完整的 5 分钟段读汇总表，首尾未对齐的部分按索引读明细。同一条 SQL 读一致快照。1 小时按 5 分钟、24 小时和 7 天按小时、30 天按 UTC 日返回，页面显示本地时间。首尾可能跨 31 个自然日。
4. 查询时按[当前价表](workbench.md)重新估价，缓存 Token 已含在输入中。缺价、缺用量，或缓存价不同而缺少必要的缓存拆分时，不给这次调用计价。部分计价只显示已知小计。估价不代表供应商账单。
5. 点开明细是一次新的有界查询。迟到记录或价表更新可能导致两次视图不同。单次最多查询 24 小时，仍保留 10,000 次运行和 32 MiB 上限。超限整批拒绝，按提示缩小到分钟或秒。

## 接入和运维边界

新部署可先创建非所有者的写入、查看角色，再审阅[分权 SQL 示例](../examples/postgres-agent/grants.sql)。该示例会撤销 PUBLIC 对专用 schema 中所有函数的默认执行权限，需核对已有授权。只在一次性空测试集群以角色管理员运行 `python scripts/check-postgres-roles.py`，脚本在回滚事务内验证两个角色。演示脚本用隔离的临时管理员建库，生产服务不应使用管理员连接。

- 数据与运维责任留在应用方。用受信任的服务端配置固定 tenant、app、environment、name。查看进程只需 schema USAGE、runs 与 rollups 的 SELECT，以及 summary 和 facts 的执行权限。写入进程还需要 ingest 和触发器相关权限，包括 runs、requests 的插入及 rollups 的插入、读取和更新。SQL 按调用者权限执行。迁移账号单独保管。
- 范围过滤无法约束能直接访问数据库的账号。多租户访问控制应由部署方通过独立数据库、角色权限或经过审查的行级安全策略实施。不要把本机 HTTP 服务公开到公网。远程查看可用[私有隧道](workbench.md#查看远端服务)。
- 只写受信任的 SDK 校验结果。记录包含标识、名称、步骤和计量，仍属于应用数据。禁止将原始对话、密钥或业务对象塞入标签。没有额外采集服务、托管数据库或自动过期。直接写入不重试，批量导出器仅对明确的临时写入错误重试。
- 当前只支持追加。直接修改、删除、清空明细或绕过触发器会使历史统计失真。备份、恢复和保留策略需要同时考虑三张表。已有 v1 记录通过适配器分批导入。自有表结构可独立实现 read、summary 回调，无需把数据库地址传给网页。
- 同一时段的热点写入会争用计数行。极高流量、长距离数据库连接和大量不同模型需要在部署环境单独压测。首尾不足 5 分钟的代价与该时段的实际记录数相关。

## 性能样例与复现

测试使用 Apple 芯片本机 PostgreSQL 17.12，单读者、预热一次后各取 30 次，分位数用排序后的最近秩。合成数据在一个业务范围内接近均匀分布。每次运行有两个模型步骤和一个工具步骤。100 万条记录、200 万次模型调用中，190 万次有用量。使用模拟价格。写入由数据库内生成 JSONB 再分批调用 ingest，未运行百万次 Agent。

| 查询 | P50 毫秒 | P95 毫秒 |
| --- | ---: | ---: |
| 1 小时汇总 | 0.831 | 0.984 |
| 24 小时汇总 | 1.276 | 1.351 |
| 7 天汇总 | 4.459 | 4.675 |
| 30 天汇总 | 13.191 | 13.419 |
| 5 分钟明细，116 条 | 0.869 | 0.997 |
| 本机 Python HTTP，30 天汇总 | 16.125 | 16.827 |
| 本机 Python HTTP，5 分钟明细 | 10.576 | 11.801 |

前五项包含 psycopg 执行与结果读取，复用已有连接。HTTP 包含建立连接、SDK 校验和响应传输，不含界面绘制。30 天返回 31 段共 8,404 字节。原始记录及索引约 1.24 GiB，汇总表及索引约 6.35 MiB。测试脚本用原记录核对运行数、成功数与输入 Token，检查计量覆盖、超限拒绝与 EXPLAIN ANALYZE 扫描计划。该样例不代表冷启动、并发吞吐或线上延迟承诺。

在独立的测试集群中，也可以设置 PGHOST 为 0700 私有 Unix 套接字目录、PGUSER 为可建库的测试角色，明确设置 PGPORT 和 PGDATABASE。运行以下命令。脚本创建随机命名的临时库，结束时删除。请使用 Python 3.10+ 与 psycopg 3。

```sh
PYTHONPATH=python/src python scripts/check-postgres.py
PYTHONPATH=python/src python scripts/bench_postgres.py --rows 1000000 --repeat 30
sh scripts/verify-postgres.sh
```
