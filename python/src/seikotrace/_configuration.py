"""Strict JSON input shared by local sidecar manifests."""

import re

from .contract import _check, _record, valid_key
from .journal import _parse_json


def _version_one(value, required, optional=""):
    if type(value) is str:
        _check(len(value) <= 1024 * 1024 and len(value.encode("utf-8")) <= 1024 * 1024)
        value = _parse_json(value)
    data = _record(value, "version " + required, optional)
    _check(type(data["version"]) is int and data["version"] == 1)
    return data


_IDENTIFIER = re.compile(r"[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", re.I)


def _case_label(value):
    return valid_key(value) and not _IDENTIFIER.search(value)
