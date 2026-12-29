"""Strict JSON input shared by local sidecar manifests."""

import json
import re

from .contract import _check, _record, valid_key
from .journal import _unique_keys


def _version_one(value, required, optional=""):
    if type(value) is str:
        _check(len(value) <= 1024 * 1024 and len(value.encode("utf-8")) <= 1024 * 1024)
        value = json.loads(value, object_pairs_hook=_unique_keys)
    data = _record(value, "version " + required, optional)
    _check(type(data["version"]) is int and data["version"] == 1)
    return data


_IDENTIFIER = re.compile(r"[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", re.I)


def _case_label(value):
    return valid_key(value) and not _IDENTIFIER.search(value)
