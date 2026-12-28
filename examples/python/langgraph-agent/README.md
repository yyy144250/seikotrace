# LangGraph 异步工单分派

`checkout` 最紧急的工单该派给谁？示例从 121 张工单里找出优先级数值最低的 `P-7`，再查支付队列的地区值班表。欧洲值班员是 Ada，美区值班员是 Lin。只有 `P-7 -> Ada` 算成功。

## 独立运行

在本目录使用 Python 3.12。将下面的 wheel 路径替换为本地构建的 SeikoTrace 安装包路径，确保只匹配一个文件。首次安装框架依赖需要访问包索引或使用本地缓存。

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt /absolute/path/to/seikotrace-*.whl
env -i PATH="$PATH" HOME="$PWD/.venv" .venv/bin/python app.py > results.json
.venv/bin/python -m json.tool results.json
```

运行时只需本目录和已安装的包。模型服务在 127.0.0.1 随机端口启动，结束后关闭。请保留 Python 断言。

## 跟着图读一次运行

从 [app.py](app.py) 的 `ticket_graph` 开始。`StateGraph` 先进入 `triage`。当模型请求执行工具时，`tools_condition` 将请求交给 `ToolNode`，结果追加到 `MessagesState` 后回到 `triage`。先查 `search_tickets`，再用工单的队列查询 `lookup_owner`。模型返回最终答案时图结束。

`run_case(mode)` 返回一条记录。在已经运行的事件循环中使用 `await run_async_case(mode)`。脚本将三条记录输出为一个 JSON 对象。下表对应每条记录的 `flow.sources` 中 `search_tickets` 的 `bytes`、`sentBytes` 和业务结果 `run.status`。

| 模式 | 工具结果 | 单次字节 | 两次携带合计 | 业务状态 |
|---|---|---:|---:|---|
| baseline | 全部工单 | 6562 | 13124 | ok |
| optimized | 最紧急工单，保留队列与地区 | 69 | 138 | ok |
| clipped | 省去地区，无法选择值班员 | 55 | 110 | error |

`run.langchain` 接收框架回调，`run.httpx_hooks(asynchronous=True)` 观察异步 HTTP 请求。`check_receipts` 逐次核对接收端的工具编号和原文，再与 SDK 的次数、字节和用量对照。第二、三次请求都带有首个工具结果，三次请求均成功也可能分派失败。模型在本机按规则应答，输入和输出每四字节向上取整计一个演示 Token，随 HTTP 响应写入 `AIMessage.usage_metadata`。无需模型账号，无法据此推算真实账单。
