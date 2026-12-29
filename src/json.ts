// Compare decimal values without depending on the optional JSON.parse reviver context.
// Input has already passed JSON syntax validation. The scanner skips the leading sign.
function decimal(token: string) {
  const [mantissa, exponent = "0"] = token.toLowerCase().split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  return digits.slice(0,end) + "e" + (Number(exponent) - fraction.length + digits.length - end);
}

// A syntactically valid JSON document has one unquoted colon per object member.
// JSON.parse collapses duplicate keys, including equivalent escape spellings.
export function parseUniqueJSON(text: string): unknown {
  let members = 0;
  const value = JSON.parse(text, (_, item) => {
    if (item && typeof item === "object" && !Array.isArray(item)) members += Object.keys(item).length;
    return item;
  });
  let quoted = false;
  const number = /[0-9.eE+-]+/y;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ":") members--;
    else if (!quoted && text[i] >= "0" && text[i] <= "9") {
      number.lastIndex = i;
      const token = number.exec(text)![0];
      i = number.lastIndex - 1;
      const parsed = Number(token);
      if (!Number.isFinite(parsed) || (token !== String(parsed) && decimal(token) !== decimal(String(parsed))))
        throw new Error("Invalid JSON number");
    }
  }
  if (members !== 0) throw new Error("Duplicate JSON key");
  return value;
}
