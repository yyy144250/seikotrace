// A syntactically valid JSON document has one unquoted colon per object member.
// JSON.parse collapses duplicate keys, including equivalent escape spellings.
export function parseUniqueJSON(text: string): unknown {
  let members = 0;
  const value = JSON.parse(text, (_, item) => {
    if (item && typeof item === "object" && !Array.isArray(item)) members += Object.keys(item).length;
    return item;
  });
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ":") members--;
  }
  if (members !== 0) throw new Error("Duplicate JSON key");
  return value;
}
