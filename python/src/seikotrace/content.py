"""Extract complete plain text only. Ignore artifacts and mixed media."""


def plain_text(content: object) -> str | None:
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return None
    parts = []
    length = 0
    for block in content:
        if isinstance(block, str):
            part = block
        elif isinstance(block, dict) and block.get("type", "text") in ("text", "input_text"):
            part = block.get("text")
        else:
            return None
        if not isinstance(part, str):
            return None
        length += len(part)
        if length > 2 * 1024 * 1024:
            return None
        parts.append(part)
    return "".join(parts)
