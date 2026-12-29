# 查到代码行，在合并前检查费用

一个工具可能只执行了一次，结果却被带给模型好几次。先找到值得看的字段，再对同一批任务核对业务结果和费用。Python 和 TypeScript 的 v1 日志可以混用。代码映射与检查策略是独立文件，旧日志无需迁移。

## 用自己的电脑复现

在仓库根目录使用 Node.js 22.22.2 和 uv。首次安装需要访问包源。独立应用在临时目录安装打包后的 SDK，实际运行 LangChain 和本机 HTTP 服务，回复、计量及单价由示例模拟。

```sh
npm ci --ignore-scripts
npm run verify:workbench
sh scripts/demo-workbench.sh check
```

1. 用终端输出的完整本机链接进入 **前后对比 → 多个案例**，保留默认候选。点击「从清单配对」，在 `artifacts/optimization` 同时选中 `reverse.json`、`policy.json`、`code.json`。核对后验证 10 对案例。点「查看规则」展开单案例费用，在「工具变化」查看 `read_bundle` 对应的代码。
2. 换方向时清空配对，用 `pairs.json` 替换 `reverse.json`，其余两份不变。两种方向复用同一批记录。
3. 查看失败反例时先把清单候选选为 `clipped`，再选 `cases.json`、`single-policy.json` 和 `code.json`。只有一个间接依赖案例带此候选，去掉补查后无法保留业务结果。

![本地合成样本里的费用超限与业务结果](images/cost-check.png)

按 Ctrl+C 关闭。可直接查看 `artifacts/optimization/report.html`。想从费用增长找到具体字段，运行 `sh scripts/demo-workbench.sh optimization`，进入「费用分析 → 分段归因」，保留默认切分，点击分析后导入 `code.json`。重点看 `read_bundle.modules` 和它的文件、行号、符号。这个模式只读取前后各 10 条记录，排除了过度裁剪的反例。

## 在自己的 CI 中比较两版

先固定输入、模型配置、工具和验收条件。为每个案例的每次重复分配不同的业务编号，把前后两次独立运行的 `run.traceId` 写入[配对清单](optimization.md#换成自己的-agent)。日志来自同一应用、环境和操作。业务成功由应用核对实际结果后设置，HTTP 200 本身无法证明成功。

```sh
d=artifacts/optimization
node dist/cli.js check "$d/runs.jsonl" --cases "$d/pairs.json" --rates "$d/rates.json" --policy "$d/policy.json" --code "$d/code.json"
PYTHONPATH=python/src python3 -m seikotrace check "$d/runs.jsonl" --cases "$d/pairs.json" --rates "$d/rates.json" --policy "$d/policy.json" --code "$d/code.json" --json
```

已安装时用 `seikotrace check` 或 `python -m seikotrace check`。可省略 `--code`，保留成本和业务检查。加 `--candidate clipped` 只配对含该候选的条目。请同时指定独立维护的必需案例集合，防止删减案例。自动化系统只放行退出码 0。

| 退出码 | 解释 | 下一步 |
| --- | --- | --- |
| 0 | pass | 符合预算，费用持平也可通过。要证明优化可使用 `verify`。 |
| 1 | fail | 优先检查由成功变成失败或取消的案例，再核对费用和上下文增幅。 |
| 2 | 输入无效 | 核对参数、权限、记录、清单与编号。 |
| 3 | inconclusive | 核对计量、缺失的价表或缓存数据、模型组合与样本覆盖。 |

原有 `verify` 成功生成报告时退出码为 0。它回答「有没有观察到下降」。`check` 回答「这批改动是否可以按策略放行」。业务明确退化时，缺少费用证据也会拦截。其余条件不完整时不会把缺失计量填成免费。

### 策略与费率

```json
{"version":1,"minPairs":2,"caseIds":["direct-1","transitive-1"],"maxCostBps":500,"maxCaseCostBps":1000,"maxInputBps":500,"maxReviewBps":500}
```

- 必填 `minPairs` 为 1～500，`maxCostBps` 同时限制总费用和每次成功成本。后者把失败开销也算在内。500 个基点等于 5%，刚好到线可以通过，基准为零时任何正增长都会超限。
- 可选 `caseIds` 要求集合完全相等。其余三项可分别约束每个案例费用、总输入 Token 和重复待查字节。启用重复量限制时要求出站证据完整。各限制为 0～1,000,000 的整数基点。
- [价表](../ci/rates.json)按每百万 Token 的美元单价填写，最多六位小数。两侧统一重算。直接传 SDK 对象时确保上游未提前舍入，已经丢失的小数信息无法恢复。
- CLI 限 16 份 JSONL、合计 32 MiB、10,000 条记录。各 JSON 清单至多 1 MiB。使用自己所有的 POSIX 普通文件，单一硬链接，权限 600。不要把真实运行文件提交到 Git 或上传公共制品。

### 可选的代码定位

```json
{
  "version": 1, "app":"bundle-agent", "environment":"demo", "name":"diagnose",
  "revision":"workspace", "traceIds":["22222222222222222222222222222222"],
  "entries":[
    {"kind":"field","name":"read_bundle","field":"modules","file":"src/bundle.ts","line":57,"symbol":"bundleTools.readBundle"}
  ]
}
```

使用 `step`、`tool` 或 `field`，仅最后一种填写 `field`。同一键只能绑定一个位置。用工程相对路径、从 1 开始的行号、静态符号和 40 或 64 位小写提交 ID。本机未提交版本可用 `workspace`。最多 512 个位置、10,000 个运行编号。清单可覆盖所选运行的超集。只显示在分析范围中实际出现的标签。框架自动步骤或未采样字段可能没有对应位置。

[示例应用](../examples/langchain-service/src/code-map.ts)在本机按源码标记生成位置。SDK 不扫描用户仓库，报告中没有源码或调用栈。请自行检查文件名、标签和符号是否适合分享。行号来自应用声明，不能证明某一行消耗了多少美元。一个字段出现在重复携带的数据中，只是值得优先检查的线索。

在应用进程中直接使用 `locateCode(records, map)` / `locate_code(records, code_map)` 和 `checkRegression(left, right, rates, policy)` / `check_regression(left, right, rates, policy)`。定位传 v1 记录数组，检查两侧分别传 `{caseId, record}` 数组。

## 仓库内的真实执行路径

[GitHub Actions](../.github/workflows/agent-cost.yml) 在主分支推送时比较推送前后版本，PR 比较目标分支基准和合并预览。两个环境各自在独立安装的 LangChain 服务上运行相同的 `optimized` 策略。候选只交付三份合成数据，保留一天。基准环境用本版本的 [比较程序](../ci/compare.mjs)、[策略](../ci/policy.json)和价表检查版本、业务案例、样例预期摘要和记录对应关系。两侧各 10 次运行，任一基准案例未成功时无法放行。如果发现反复携带的工具字段且有精确映射，比较程序会在 GitHub 里标注候选文件和行号。

本地运行 `sh ci/test.sh` 可单独验证三种方向。先独立采集一组参考记录，再分别运行同策略、完整清单、过度裁剪，共 40 次。预期收到一次通过和两次拦截。过度裁剪只用于五个间接依赖案例，其余五个使用正常策略。该脚本验证拦截符合预期后返回 0。

迁移到自己的项目时，替换示例应用、验收规则、案例集、价格和阈值。保护工作流、采集程序与基准配置，必要时把检查设置为合并必需项。逐次对比可能漏掉长期小幅上涨，建议定期与固定版本复核。任务自报的记录与预期摘要无法防止恶意伪造。
