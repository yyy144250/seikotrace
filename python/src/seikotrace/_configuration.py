"""Strict JSON input shared by local sidecar manifests."""

import json

from .contract import _check, _record
from .journal import _unique_keys


def _version_one(value, required, optional=""):
    if type(value) is str:
        _check(len(value) <= 1024 * 1024 and len(value.encode("utf-8")) <= 1024 * 1024)
        value = json.loads(value, object_pairs_hook=_unique_keys)
    data = _record(value, "version " + required, optional)
    _check(type(data["version"]) is int and data["version"] == 1)
    return data
