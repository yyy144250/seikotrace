"""Per-operation matching. The caller holds the run lock for every mutation."""

import hmac
import json
import secrets

from .contract import valid_field_label

_MAX_TEXT = 2 * 1024 * 1024


def field_config(value):
    if value is None:
        return {}
    if type(value) is not dict or len(value) > 32:
        raise ValueError("Expected a bounded tool allowlist")
    config = {}
    for name, fields in value.items():
        if (not valid_field_label(name) or type(fields) not in (tuple, list) or len(fields) > 32
                or not all(map(valid_field_label, fields)) or len(set(fields)) != len(fields)):
            raise ValueError("Invalid tool field allowlist")
        config[name] = tuple(fields)
    return config


def _encode(text, limit=_MAX_TEXT):
    if type(text) is str and len(text) <= limit:
        try:
            data = text.encode()
            if len(data) <= limit:
                return data
        except UnicodeError:
            pass
    return None


def _sizes(text, names):
    if not names:
        return []
    try:
        data = json.loads(text)
        if type(data) is dict:
            return [dict(name=n, bytes=len(json.dumps(data[n], ensure_ascii=False,
                         separators=(",", ":"), allow_nan=False).encode())) for n in names if n in data]
    except (ValueError, RecursionError, OverflowError):
        pass
    return []


class Flow:
    def __init__(self, fields):
        self._fields = fields
        self._secret = secrets.token_bytes(32)
        self._inputs = set()
        self._refs = {}
        self._pending = {}
        self._inflight = {}
        self.value = dict(version=1, sources=[], events=[], dropped=0)

    def _hash(self, data):
        return hmac.digest(self._secret, data, "sha256")

    def drop(self):
        self.value["dropped"] = min(10**9, self.value["dropped"] + 1)

    def tool_input(self, row, text):
        data = _encode(text)
        if data is not None and "repeated" not in row:
            key = self._hash(row["name"].encode() + b"\0" + data)
            row["repeated"] = key in self._inputs
            self._inputs.add(key)

    def capture(self, row, ref, text):
        self._pending.pop(row["id"], None)
        row.pop("outputBytes", None)
        key, data = _encode(ref, 512), _encode(text)
        if data is None:
            return self.drop()
        row["outputBytes"] = len(data)
        if ref is None:
            return
        if not key or not ref.strip():
            return self.drop()
        source = dict(toolId=row["id"], name=row["name"], bytes=len(data),
                      preparedCopies=0, preparedRequests=0, preparedBytes=0,
                      sentCopies=0, sentRequests=0, sentBytes=0)
        fields = _sizes(text, self._fields.get(row["name"]))
        if fields:
            source["fields"] = fields
        self._pending[row["id"]] = self._hash(key), self._hash(data), source

    def finish_tool(self, row):
        item = self._pending.pop(row["id"], None)
        if not item or row["status"] != "ok":
            return
        key, content, source = item
        if key in self._refs:
            self._refs[key] = None
            return self.drop()
        self._refs[key] = content, source
        self.value["sources"].append(source)

    def match(self, items, unknown):
        if (type(items) not in (list, tuple) or len(items) > 256
                or type(unknown) is not int or not 0 <= unknown <= 10**9 - len(items)):
            return None
        matches = []
        for item in items:
            if type(item) in (list, tuple) and len(item) == 2:
                key = _encode(item[0], 512)
                found = self._refs.get(self._hash(key)) if key else None
                data = _encode(item[1]) if found else None
                if data is not None and found[0] == self._hash(data):
                    matches.append(found[1])
                    continue
            unknown += 1
        return matches, unknown

    def observe(self, stage, result, **metadata):
        if result is None or len(self.value["events"]) >= 512:
            return self.drop()
        matches, unknown = result
        ids, seen = [], set()
        for source in matches:
            key = source["toolId"]
            ids.append(key)
            source[stage + "Copies"] += 1
            source[stage + "Bytes"] += source["bytes"]
            if key not in seen:
                seen.add(key)
                source[stage + "Requests"] += 1
        self.value["events"].append(dict(stage=stage, toolIds=ids, unknown=unknown, **metadata))

    def dispatch(self, items, unknown):
        t = self.value.setdefault("transport", dict(attempts=0, returned=0, errors=0))
        t["attempts"] += 1
        ticket = t["attempts"]
        if len(self._inflight) >= 512:
            self.drop()
            return None
        # Snapshot matches now, so a later tool cannot claim an earlier request.
        self._inflight[ticket] = self.match(items, unknown)
        return ticket

    def returned(self, ticket, status):
        if ticket not in self._inflight or type(status) is not int or not 100 <= status <= 599:
            return
        result = self._inflight.pop(ticket)
        t = self.value["transport"]
        t["returned"] += 1
        t["errors"] += int(not 200 <= status < 300)
        if result is not None and sum(s["bytes"] for s in result[0]) > 2 * _MAX_TEXT:
            result = None
        self.observe("sent", result, httpStatus=status, requestIndex=ticket)

    def close(self):
        self.value["dropped"] += len(self._inflight)
        self._inflight.clear()
        self._secret = None
        self._inputs.clear()
        self._refs.clear()
        self._pending.clear()
        return self.value


def transport_gap(flow, spans):
    t = flow.get("transport")
    if not t:
        return False
    models = [s for s in spans if s["kind"] == "model"]
    return (t["attempts"] != t["returned"]
            or t["attempts"] != len(models) - flow.get("localHits", 0)
            or t["errors"] > sum(s["status"] == "error" for s in models))
