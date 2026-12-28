# LangChain 构建体积诊断

`web-42` 哪个模块增量最大，超标多少，归谁处理？示例用 `create_agent` 执行两个工具，目标答案是 `charts/map.js +3400 B -> maps`。该模块增加了 8,400 字节，单模块限额是 5,000 字节。

## 独立运行

在本目录使用 Python 3.12。将下面的 wheel 路径替换为本地构建的 SeikoTrace 安装包路径，确保只匹配一个文件。首次安装框架依赖需要访问包索引或使用本地缓存。

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt /absolute/path/to/seikotrace-*.whl
env -i PATH="$PATH" HOME="$PWD/.venv" .venv/bin/python app.py > results.json
.venv/bin/python -m json.tool results.json
```

独立运行只需本目录和已安装的包。运行时启用 127.0.0.1 随机端口，结束时关闭服务。请保留 Python 断言。

## 读结果

`run_case(mode)` 每次返回一条记录。脚本输出包含三条记录的 JSON 对象。看各自的 `run.status`，再看 `flow.sources` 中 `read_bundle` 的 `bytes` 和 `sentBytes`。

| 模式 | 工具返回值 | 单次字节 | 两次携带合计 | 业务状态 |
|---|---|---:|---:|---|
| baseline | 161 个模块 | 8078 | 16156 | ok |
| optimized | 增量最大的模块及负责人 | 64 | 128 | ok |
| clipped | 省去负责人 | 49 | 98 | error |

从 [app.py](app.py) 的 `run_case` 开始。第一次模型调用要求读报告，第二次带着报告查询预算，第三次同时带着报告和预算给出结论。报告只查一次。若删掉 `owner`，即使三次请求均成功，答案也只能给出 `unknown`。

`run.langchain` 接收框架回调，`run.httpx_hooks()` 观察同步客户端的请求。`check_receipts` 将 HTTP 接收端看到的工具编号和原文与真实工具返回值逐次比较，再核对 SDK 的次数、字节和用量。模型由本机规则模拟，输入和输出每四字节向上取整计一个演示 Token，经 HTTP 响应传入 `AIMessage.usage_metadata`。无需模型账号，无法据此推算真实账单。
