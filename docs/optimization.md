# 从一次费用上涨到验证修复

先用两段运行记录定位变化，再用同一批业务输入检验改动。分段数据能提示排查方向。只有业务方知道两版是否在做同一道题、执行相同的验收规则。

## 在本机复现

按[工作台说明](workbench.md)安装依赖。第一次在仓库根目录运行 `npm run verify:workbench`，已有本版演示数据时直接执行下列命令。重新生成会更新 `artifacts/optimization` 中的演示文件，真实日志请另存。

```sh
sh scripts/demo-workbench.sh optimization
```

打开终端输出的完整本机链接，不要转发。按 Ctrl+C 退出服务。也可直接打开同目录下的 `report.html`，结构化结果在 `report.json`。

1. **费用分析 → 分段归因 → 分析费用变化**。保留默认切分。前十次只取必要字段，后十次返回整个依赖列表。业务量相同，平均每次多花约 0.021187 美元。看模型、步骤、输入输出，再检查反复出现的 `read_bundle.modules`。可以先返回摘要和模块编号，需要时按编号查具体依赖。
2. **前后对比 → 多个案例 → 从清单配对**。选择 `artifacts/optimization/pairs.json`，选「精简上下文」，验证十对案例。此处按基线到改进版对比，方向与上一步相反，复用同一批记录。
3. **检查过度裁剪**。完整日志还保留一次省略详情查询而失败的运行。用下方第二条验证命令或离线报告查看。若只看费用，容易漏掉这次业务回退。

![本机演示中的分段费用归因及工具字段线索](images/diagnosis.png)

独立 LangChain 应用实际执行工具和业务验收。直接依赖、间接依赖两种情形各重复五次。模型回复、计量和费率由回环测试环境模拟。示例费率按每百万 Token 计价，输入 2 美元、缓存读取 1 美元、输出 4 美元。

| 十对案例 | 完整列表 | 摘要与按需查询 |
| --- | ---: | ---: |
| 业务成功 | 10/10 | 10/10 |
| 模型调用 | 30 | 35 |
| 输入 Token | 110,820 | 4,355 |
| 发送的工具结果字节 | 381,400 | 2,330 |
| 重复携带字节 | 190,600 | 1,195 |
| 估算费用（美元） | 0.226960 | 0.015090 |

按需查询增加五次调用，输入缩小带来的降幅更大。过度裁剪只测了一个间接依赖案例，成功从 1/1 降至 0/1。不能把它当成十对案例的第三组。

## 在终端复核

```sh
d=artifacts/optimization
node dist/cli.js verify "$d/runs.jsonl" --cases "$d/cases.json" --rates "$d/rates.json" --goal context
node dist/cli.js verify "$d/runs.jsonl" --cases "$d/cases.json" --rates "$d/rates.json" --goal context --candidate clipped
PYTHONPATH=python/src python3 -m seikotrace verify "$d/runs.jsonl" --cases "$d/cases.json" --rates "$d/rates.json" --goal context --json
```

安装 SDK 后可分别用 `seikotrace verify` 和 `python -m seikotrace verify`。默认目标是 `cost`，默认候选是 `optimized`。成功产出报告时退出码为零。使用此命令时，CI 需读 `--json` 的 `verdict`。要按预算和业务结果直接判断退出码，请用 [`check`](cost-check.md)。

| verdict | 下一步 |
| --- | --- |
| observed | 本批总费用和每次成功成本都下降。上下文目标还要求发送量与重复量都下降。继续扩大业务样本。 |
| regression | 原先成功的案例出现失败。先定位失败案例，再看费用。 |
| inconclusive | 查 blockers，例如取消、本地缓存、计量缺失、模型构成变化。 |
| not_observed | 证据可用，但本批没有达到所选目标。检查哪项指标未改善。 |

## 换成自己的 Agent

应用保存带上下文数据流的 v1 记录和业务结果，失败也要保留。普通分段可以用独立时间窗口。做验证时提前分配不含隐私的案例编号，在两版固定输入、工具、预算和验收条件，每次重复使用不同编号。按实际运行 ID 写清单，避免根据时间或排列顺序猜测。

```json
[{
  "caseId": "direct-1",
  "baseline": "11111111111111111111111111111111",
  "optimized": "22222222222222222222222222222222"
}]
```

- 替换为各自的 `run.traceId`。同一应用、环境、操作下，每条记录仅用一次。可选的 `clipped` 引用也必须存在。工作台展示的二十条记录使用 `pairs.json`，完整二十一条使用 `cases.json`。
- 清单支持 1～500 个案例。价表格式见演示 `rates.json`。CLI 的清单与价表各至多 1 MiB，最多 16 个日志文件、合计 32 MiB 和 10,000 条记录。在 POSIX 文件系统使用本人所有的私有文件，权限设为 600。
- 直接在服务里分析可传入两组上下文记录和同一份价表。TypeScript 使用 `diagnoseCost(before, after, rates)`，Python 使用 `diagnose_cost(before, after, rates)`。做验证时将每条记录与案例编号组成 `{"caseId": "direct-1", "record": ...}`，传给 `verifyOptimization(left, right, rates, "context")` 或 `verify_optimization(left, right, rates, "context")`。详细归因建议每段至少十次，样本不足时先补数据。
- 使用 [PostgreSQL 工作台](postgres.md)时，从相邻时段的汇总按需加载明细。若汇总与明细的计量、价格或样本不一致，先刷新或缩短范围。无需在应用进程扫描整张历史表。

## 怎样理解金额

总费用变化分成两部分。业务量影响等于运行次数差乘旧单次费用，单次费用影响等于新运行次数乘单次费用差。模型、直接父步骤和 Token 类别从三个角度拆解同一个单次差额，跨维度相加会重复计算。重复字节只提示要查哪个工具或字段，不能直接折算为可节省金额。结果依赖调用方上报的业务状态、计量和同一份价表，不含未计入的基础设施或外部工具费用。
