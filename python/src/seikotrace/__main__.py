"""Inspect local v1 evidence from the terminal or a loopback workbench."""

import argparse
import json
import re
import sys
from pathlib import Path

from . import Journal, JournalError, analyze_context, compare_context
from .journal import _parse_json


def _rates(path):
    if path is None:
        return []
    with path.open("rb") as stream:
        raw = stream.read(1024 * 1024 + 1)
    if len(raw) > 1024 * 1024:
        raise ValueError("Rate file too large")
    return _parse_json(raw.decode("utf-8"))


def _single(path):
    records = Journal(path).read()
    try:
        value = next(records, None)
        if value is None or next(records, None) is not None:
            raise ValueError("Provide one record per side for the same business case")
        return value
    finally:
        records.close()


def _usd(value):
    return "未知" if value is None else f"${value:.12f}".rstrip("0").rstrip(".")


def _summary(result):
    m = result["metrics"]
    scope = result["scope"]
    lines = [
        f'{scope["app"]} / {scope["environment"]} / {scope["operation"]}',
        f'运行 {m["runs"]} 次，成功 {m["ok"]}，失败 {m["error"]}，取消 {m["canceled"]}，结果未知 {m["unknown"]}',
        f'出站记录完整 {result["completeRuns"]}/{m["runs"]}，已匹配工具结果 {result["sentBytes"]:,} B，'
        f'其中可复核的重复内容 {result["reviewBytes"]:,} B',
        f'模型调用 {m["modelCalls"]} 次，有计量 {m["metered"]} 次，已计价 {m["priced"]} 次，'
        f'已计价部分 {_usd(m["costUsd"])}，每次成功 {_usd(m["perSuccessUsd"])}',
    ]
    if m["metered"]:
        lines.append(f'已报告输入 {m["input"]:,}、输出 {m["output"]:,} Token，缓存有报告 {m["cacheReports"]} 次')
    for tool in result["tools"][:5]:
        lines.append(f'• {tool["name"]}  发送 {tool["sentBytes"]:,} B，重复待查 {tool["reviewBytes"]:,} B。'
                     + tool["recommendation"])
        if tool["fields"] and tool["fields"][0]["reviewCompactBytes"]:
            field = tool["fields"][0]
            lines.append(f'  优先看 {field["name"]}，重复携带的紧凑 JSON 值约 {field["reviewCompactBytes"]:,} B')
    return "\n".join(lines)


def _comparison(result):
    title = {
        "observed": "本案例保持成功，重复内容、发送量与估算费用均下降",
        "regression": "业务回归，原先成功的案例改后失败或取消",
        "inconclusive": "证据不足，无法确认节省",
        "not_observed": "未同时观察到重复内容、发送量与费用下降",
    }[result["verdict"]]
    reasons = {
        "local_cache": "存在本地缓存", "model_mix_changed": "模型占比变化",
        "no_success": "至少一侧未成功", "unknown_outcome": "业务结果未知",
        "incomplete_cost": "费用计量不完整", "incomplete_context": "出站证据不完整",
    }
    lines = [title]
    if result["sentDeltaBytes"] is not None:
        lines.append(f'改后减改前，工具发送量 {result["sentDeltaBytes"]:+,} B，'
                     f'可复核重复量 {result["reviewDeltaBytes"]:+,} B')
    if result["inputDelta"] is not None:
        lines.append(f'输入变化 {result["inputDelta"]:+,} Token')
    if result["costDeltaUsd"] is not None:
        lines.append(f'按提供的价格估算，费用变化 {result["costDeltaUsd"]:+.12f} USD')
    if result["verdict"] == "inconclusive":
        lines.append("、".join(reasons[k] for k in result["blockers"]))
    return "\n".join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(prog="python -m seikotrace", description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for action in ("summary", "compare"):
        cmd = commands.add_parser(action)
        cmd.add_argument("journal" if action == "summary" else "before")
        if action == "compare":
            cmd.add_argument("after")
        cmd.add_argument("--rates", type=Path, help="local price list in USD per million tokens")
        cmd.add_argument("--json", action="store_true")
    verification = commands.add_parser("verify", help="verify paired cases from private journals",
                                       allow_abbrev=False, exit_on_error=False)
    check = commands.add_parser("check", help="check private case pairs against a cost policy",
                                allow_abbrev=False, exit_on_error=False)
    ui = commands.add_parser("ui", help="serve the local workbench on 127.0.0.1",
                             allow_abbrev=False, exit_on_error=False)
    ui.add_argument("files", nargs="*", metavar="FILE", type=Path, help="default: ./seikotrace.jsonl")
    ui.add_argument("--rates", type=Path, action="append", default=[], help="local price list in USD per million tokens")
    ui.add_argument("--port", action="append", default=[], help="listen port (default: automatic)")
    ui.add_argument("--demo", action="count", default=0, help="label the supplied measurements as demo data")
    argv = sys.argv[1:] if argv is None else argv
    if argv and argv[0] in ("verify", "check"):
        from .verify_cli import verify

        if argv[0] == "check":
            return verify(check, argv[1:], check=True)
        return verify(verification, argv[1:])
    if argv and argv[0] == "ui":
        from .ui import serve

        # Accept files between flags. Never echo private paths or invalid values.
        try:
            args, unknown = ui.parse_known_intermixed_args(argv[1:])
        except argparse.ArgumentError:
            ui.error("Invalid workbench arguments")
        if unknown or len(args.rates) > 1 or len(args.port) > 1 or args.demo > 1:
            ui.error("Invalid workbench arguments")
        port = args.port[0] if args.port else "0"
        if not re.fullmatch("[0-9]{1,5}", port) or int(port) > 65535:
            ui.error("Expected a port from 0 to 65535")
        try:
            return serve(args.files, rates=args.rates[0] if args.rates else None,
                         port=int(port), demo=bool(args.demo))
        except OSError:
            parser.error("Could not start the local workbench")
    args = parser.parse_args(argv)
    try:
        rates = _rates(args.rates)
        if args.command == "summary":
            result = analyze_context(Journal(args.journal).read(), rates)
            if not result["runs"]:
                parser.error("没有运行记录，请检查文件和导出状态")
            render = _summary
        else:
            result = compare_context(_single(args.before), _single(args.after), rates)
            render = _comparison
    except (ValueError, OSError, RecursionError) as exc:
        # Do not print file paths or codec/JSON fragments supplied by users.
        message = str(exc) if type(exc) is ValueError or isinstance(exc, JournalError) else "Invalid local input"
        parser.error(message)
    print(json.dumps(result, ensure_ascii=False, indent=2) if args.json else render(result))


if __name__ == "__main__":
    sys.exit(main())
