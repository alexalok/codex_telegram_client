/** Telegram's HTML subset, generated from Markdown rather than trusting raw HTML. */
export interface Chunk {
  html: string;
  text: string;
}
type Tag = { name: string; open: string };
type Node = string | { tag: Tag; children: Node[] };
type Atom = { text: string; tags: Tag[] };
/** Bound Telegram text without splitting a UTF-16 surrogate pair. */
export function truncateText(text: string, limit: number): string {
  const clipped = text.slice(0, limit);
  return /[\uD800-\uDBFF]$/.test(clipped) ? clipped.slice(0, -1) : clipped;
}
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
export function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(
      /&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi,
      (entity, name: string) => {
        const known: Record<string, string> = {
          amp: "&",
          lt: "<",
          gt: ">",
          quot: '"',
          apos: "'",
        };
        if (known[name]) return known[name];
        const code = name.startsWith("#x")
          ? Number.parseInt(name.slice(2), 16)
          : Number.parseInt(name.slice(1), 10);
        return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : entity;
      },
    );
}
const node = (name: string, children: Node[], attributes = ""): Node => ({
  tag: { name, open: `<${name}${attributes}>` },
  children,
});
function inline(text: string): Node[] {
  const nodes: Node[] = [];
  let plain = "";
  const flush = () => {
    if (plain) nodes.push(plain);
    plain = "";
  };
  for (let i = 0; i < text.length; ) {
    const char = text[i] ?? "";
    if (char === "\\" && i + 1 < text.length) {
      plain += text[i + 1];
      i += 2;
      continue;
    }
    if (char === "`") {
      flush();
      const marker = /^`+/.exec(text.slice(i))?.[0] ?? "`";
      const end = text.indexOf(marker, i + marker.length);
      nodes.push(
        node("code", [
          text.slice(i + marker.length, end < 0 ? text.length : end),
        ]),
      );
      i = end < 0 ? text.length : end + marker.length;
      continue;
    }
    const image = text.startsWith("![", i);
    const bracket = image ? i + 1 : i;
    if (text[bracket] === "[") {
      const middle = text.indexOf("](", bracket + 1);
      if (middle >= 0) {
        let depth = 1;
        let end = middle + 2;
        for (; end < text.length; end++) {
          if (text[end] === "(") depth++;
          if (text[end] === ")" && --depth === 0) break;
        }
        if (depth === 0) {
          flush();
          const label = text.slice(bracket + 1, middle);
          const url = text.slice(middle + 2, end).replace(/^<|>$/g, "");
          nodes.push(
            !image && /^(https?:\/\/|tg:\/\/|mailto:)/i.test(url)
              ? node("a", inline(label), ` href="${escapeHtml(url)}"`)
              : label,
          );
          i = end + 1;
          continue;
        }
      }
    }
    const marker = ["**", "__", "~~", "*", "_"].find(
      (candidate) =>
        text.startsWith(candidate, i) &&
        !/\s/.test(text[i + candidate.length] ?? " ") &&
        !(candidate.includes("_") && /[\p{L}\p{N}]/u.test(text[i - 1] ?? "")),
    );
    if (marker) {
      flush();
      const end = text.indexOf(marker, i + marker.length);
      const content = text.slice(
        i + marker.length,
        end < 0 ? text.length : end,
      );
      nodes.push(
        node(
          marker.length === 2 ? (marker === "~~" ? "s" : "b") : "i",
          inline(content),
        ),
      );
      i = end < 0 ? text.length : end + marker.length;
      continue;
    }
    plain += char;
    i++;
  }
  flush();
  return nodes;
}
function blocks(markdown: string): Node[] {
  const nodes: Node[] = [];
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fence = /^\s*(`{3,}|~{3,})([\w-]*)\s*$/.exec(line);
    if (fence) {
      const content: string[] = [];
      const marker = fence[1] ?? "```";
      while (++i < lines.length && !(lines[i] ?? "").trim().startsWith(marker))
        content.push(lines[i] ?? "");
      nodes.push(
        node("pre", [
          node(
            "code",
            [content.join("\n")],
            fence[2] ? ` class="language-${fence[2]}"` : "",
          ),
        ]),
      );
    } else if (/^>\s?/.test(line)) {
      const content = [line.replace(/^>\s?/, "")];
      while (/^>\s?/.test(lines[i + 1] ?? ""))
        content.push((lines[++i] ?? "").replace(/^>\s?/, ""));
      nodes.push(node("blockquote", inline(content.join("\n"))));
    } else {
      const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
      nodes.push(
        ...(heading ? [node("b", inline(heading[1] ?? ""))] : inline(line)),
      );
    }
    if (i < lines.length - 1) nodes.push("\n");
  }
  return nodes;
}
function flatten(nodes: Node[], tags: Tag[], atoms: Atom[]): void {
  for (const value of nodes) {
    if (typeof value === "string")
      for (const text of value) atoms.push({ text, tags });
    else flatten(value.children, [...tags, value.tag], atoms);
  }
}
function chunk(atoms: Atom[]): Chunk {
  let html = "";
  let tags: Tag[] = [];
  for (const atom of atoms) {
    let common = 0;
    while (tags[common] && tags[common] === atom.tags[common]) common++;
    for (let i = tags.length - 1; i >= common; i--)
      html += `</${tags[i]?.name}>`;
    for (const tag of atom.tags.slice(common)) html += tag.open;
    html += escapeHtml(atom.text);
    tags = atom.tags;
  }
  for (const tag of [...tags].reverse()) html += `</${tag.name}>`;
  return { html, text: atoms.map((atom) => atom.text).join("") };
}
export function renderMarkdown(markdown: string, limit = 4096): Chunk[] {
  if (limit < 2)
    throw Error("HTML chunk limit must allow a complete Unicode code point");
  const atoms: Atom[] = [];
  flatten(blocks(markdown), [], atoms);
  const chunks: Chunk[] = [];
  for (let start = 0; start < atoms.length; ) {
    let end = start;
    let size = 0;
    let boundary = start;
    while (
      end < atoms.length &&
      size + (atoms[end]?.text.length ?? 0) <= limit
    ) {
      const atom = atoms[end];
      if (!atom) break;
      size += atom.text.length;
      end++;
      if (
        size >= limit / 2 &&
        ((atom.text === "\n" && atoms[end - 2]?.text === "\n") ||
          (atom.tags.some((t) => t.name === "pre") &&
            !atoms[end]?.tags.some((t) => t.name === "pre")))
      )
        boundary = end;
    }
    if (end < atoms.length && boundary > start) end = boundary;
    chunks.push(chunk(atoms.slice(start, end)));
    start = end;
  }
  return chunks;
}
