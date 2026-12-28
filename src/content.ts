// Exclude artifacts, metadata and partial text from mixed media.
export function plainText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return;
  let text = "";
  for (const block of content) {
    if (typeof block === "string") text += block;
    else if (block && (block.type === undefined || block.type === "text" || block.type === "input_text")
      && typeof block.text === "string") text += block.text;
    else return;
    if (text.length > 2 * 1024 * 1024) return;
  }
  return text;
}
