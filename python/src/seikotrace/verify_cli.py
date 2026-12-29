"""Resolve a private case manifest against local v1 journals for verify and check."""

import argparse
import json
import os
import stat
from contextlib import closing
from decimal import ROUND_HALF_UP, localcontext
from pathlib import Path

from ._configuration import _case_label
from .cost import _rates
from .journal import Journal, _access, _unique_keys
from .locations import locate_code
from .regression import check_regression
from .verification import verify_optimization


def _private_json(path, expected):
    if os.name != "posix" or not getattr(os, "O_NOFOLLOW", 0):
        raise ValueError()
    with _access(path, False) as stream:
        if stream is None:
            raise ValueError()
        size = os.fstat(stream.fileno()).st_size
        if not 0 < size <= 1024 * 1024:
            raise ValueError()
        raw = stream.read(size)
        if len(raw) != size:
            raise ValueError()
    value = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_keys)
    # The SDK also accepts JSON text. A file must contain the object itself.
    if type(value) is not expected:
        raise ValueError()
    return value


def _records(paths):
    remaining = 32 * 1024 * 1024
    records, requests = {}, set()
    for path in paths:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= remaining:
            raise ValueError()
        remaining -= info.st_size
        with closing(Journal(path, max_bytes=info.st_size).read()) as rows:
            count = len(records)
            for record in rows:
                run = record["run"]
                if len(records) >= 10_000 or run["traceId"] in records:
                    raise ValueError()
                records[run["traceId"]] = record
                for span in run["spans"]:
                    if "requestId" in span:
                        if span["requestId"] in requests:
                            raise ValueError()
                        requests.add(span["requestId"])
            if len(records) == count:
                raise ValueError()
    return records


def _pairs(records, manifest, candidate):
    # Consume every referenced trace exactly once, even alternatives outside the selected subset.
    before, after, labels = [], [], set()
    scope = None
    for row in manifest:
        if (type(row) is not dict or not {"caseId", "baseline", "optimized"} <= row.keys()
                or row.keys() - {"caseId", "baseline", "optimized", "clipped"}):
            raise ValueError()
        label = row["caseId"]
        if not _case_label(label) or label in labels:
            raise ValueError()
        labels.add(label)
        matched = {}
        for key in ("baseline", "optimized", "clipped"):
            if key not in row:
                continue
            if type(row[key]) is not str or row[key] not in records:
                raise ValueError()
            matched[key] = records.pop(row[key])
            run = matched[key]["run"]
            identity = run["app"], run["environment"], run["name"]
            if scope is not None and identity != scope:
                raise ValueError()
            scope = identity
        if candidate in matched:
            before.append(dict(caseId=label, record=matched["baseline"]))
            after.append(dict(caseId=label, record=matched[candidate]))
    if not before:
        raise ValueError()
    return before, after


def _summary(result):
    def money(value):
        if value is None:
            return "未知"
        # Match the Node CLI's ten significant digits and decimal display down to $0.000001.
        with localcontext() as ctx:
            ctx.prec, ctx.rounding = 10, ROUND_HALF_UP
            amount = ctx.create_decimal_from_float(value).normalize()
            return "$" + (format(amount, "f") if -6 <= amount.adjusted() < 21 else str(amount).lower())

    a, b = result["before"], result["after"]
    return [f'业务成功 {a["ok"]}/{a["runs"]} → {b["ok"]}/{b["runs"]}',
            f'总费用 {money(a["costUsd"])} → {money(b["costUsd"])}',
            f'每次成功成本 {money(a["perSuccessUsd"])} → {money(b["perSuccessUsd"])}']


def _format(result):
    title = {
        "observed": "本批案例达到验证目标",
        "regression": "出现业务回退",
        "inconclusive": "证据不足，暂不能确认优化",
        "not_observed": "本批案例未达到验证目标",
    }[result["verdict"]]
    a, b = result["before"], result["after"]
    context = result["goal"] == "context"
    lines = [title + (" · 上下文与费用" if context else " · 费用"), *_summary(result)]
    if context:
        for name, key in (("重复字节", "reviewBytes"), ("发送字节", "sentBytes")):
            left, right = ("未知" if side[key] is None else side[key] for side in (a, b))
            lines.append(f"{name} {left} → {right}")
    if result["blockers"]:
        lines.append("需核对 " + " / ".join(result["blockers"]))
    return "\n".join(lines)


def _format_check(result):
    title = {"pass": "成本检查通过", "fail": "发现回退", "inconclusive": "证据不足"}
    labels = {"business": "业务回退", "total_cost": "总费用超限", "success_cost": "每次成功成本超限",
              "input": "输入超限", "review": "重复字节超限", "case_cost": "案例费用超限"}
    lines = [title[result["status"]], *_summary(result["verification"])]
    if result["blockers"]:
        lines.append("需核对 " + " / ".join(result["blockers"]))
    for item in result["violations"]:
        lines.append(labels[item["rule"]] + (" " + item["caseId"] if "caseId" in item else ""))
    if "code" in result:
        code = result["code"]
        lines.append(f'代码版本 {code["revision"]}，匹配 {len(code["locations"])} 项，未定位 {len(code["missing"])} 项')
        for row in code["locations"][:5]:
            name = row["name"] + ("." + row["field"] if "field" in row else "")
            lines.append(f'{row["kind"]} {name}  {row["file"]}:{row["line"]}  {row["symbol"]}')
    return "\n".join(lines)


def verify(parser, argv, *, check=False):
    parser.add_argument("files", nargs="+", type=Path, metavar="FILE")
    parser.add_argument("--cases", required=True, type=Path, metavar="FILE")
    parser.add_argument("--rates", required=True, type=Path, metavar="FILE")
    if check:
        parser.add_argument("--policy", required=True, type=Path, metavar="FILE")
        parser.add_argument("--code", type=Path, metavar="FILE")
    else:
        parser.add_argument("--goal", choices=("cost", "context"), default="cost")
    parser.add_argument("--candidate", choices=("optimized", "clipped"), default="optimized")
    parser.add_argument("--json", action="store_true")
    flags = [arg for arg in argv if arg.startswith("-")]
    allowed = {"--cases", "--rates", "--candidate", "--json"} | ({"--policy", "--code"} if check else {"--goal"})
    if (not all(argv) or len(set(flags)) != len(flags)
            or (list(argv) not in (["--help"], ["-h"]) and set(flags) - allowed)):
        parser.error("Invalid verification arguments")
    try:
        args = parser.parse_intermixed_args(argv)
    except argparse.ArgumentError:
        parser.error("Invalid verification arguments")
    if len(args.files) > 16:
        parser.error("Expected at most 16 journals")
    try:
        manifest = _private_json(args.cases, list)
        if not 1 <= len(manifest) <= 500:
            raise ValueError()
        rates = _private_json(args.rates, list)
        _rates(rates)
        if any(r.keys() != {"provider", "model", "input", "cached", "output"} for r in rates):
            raise ValueError()
        before, after = _pairs(_records(args.files), manifest, args.candidate)
        if check:
            result = check_regression(before, after, rates, _private_json(args.policy, dict))
            if args.code is not None:
                result["code"] = locate_code([row["record"] for row in after], _private_json(args.code, dict))
        else:
            result = verify_optimization(before, after, rates, args.goal)
    except (ValueError, OSError, RecursionError):
        parser.error("Check private file permissions, complete journals, case references and rates"
                     + (", policy and code map" if check else ""))
    render = _format_check if check else _format
    print(json.dumps(result, ensure_ascii=False, indent=2) if args.json else render(result))
    if check:
        return {"pass": 0, "fail": 1, "inconclusive": 3}[result["status"]]
