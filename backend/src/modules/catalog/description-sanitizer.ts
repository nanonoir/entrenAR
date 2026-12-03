import { load } from "cheerio";

/**
 * The single product-description policy, shared by the scraper, the catalog import, the promotion
 * extract and the in-place remediation command. Output is rebuilt from a parsed tree, so only the
 * tags below can appear, without attributes (except a safe `href` on links), and all text is escaped.
 */
const ALLOWED_TAGS = new Set([
  "a", "b", "blockquote", "br", "div", "em", "h2", "h3", "h4", "h5", "h6", "i", "li", "ol", "p", "small",
  "strong", "sub", "sup", "table", "tbody", "td", "th", "thead", "tr", "u", "ul",
]);
/** Removed together with everything inside them. Unlisted tags are unwrapped: their text is kept. */
const DROPPED_WITH_CONTENT = new Set([
  "applet", "audio", "button", "canvas", "embed", "form", "frame", "frameset", "head", "iframe", "math", "noscript",
  "object", "script", "select", "style", "svg", "template", "textarea", "title", "video",
]);
/** Third-party storefront widgets are pasted after the real copy, behind `<!-- <name>:start` comments. */
const INJECTED_BLOCK_MARKER = /<!--\s*[\w-]+:start\b/i;
const SAFE_HREF = /^(?:https?:\/\/|mailto:)/i;

interface ParsedNode {
  type: string;
  data?: string;
  name?: string;
  attribs?: Record<string, string>;
  children?: ParsedNode[];
}

export function sanitizeDescription(value: string): string {
  const marker = INJECTED_BLOCK_MARKER.exec(value);
  const source = marker ? value.slice(0, marker.index) : value;
  const root = load(source, null, false).root()[0] as unknown as ParsedNode;
  return render(root.children ?? [])
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n\s*/g, "\n")
    .trim();
}

function render(nodes: readonly ParsedNode[]): string {
  return nodes.map(renderNode).join("");
}

function renderNode(node: ParsedNode): string {
  // The parser already decoded entities; `\s` also folds non-breaking spaces into plain ones.
  if (node.type === "text") return escapeText((node.data ?? "").replace(/ /g, " "));
  const name = node.name?.toLowerCase();
  // Comments and doctypes carry no tag name.
  if (!name || DROPPED_WITH_CONTENT.has(name)) return "";
  const content = render(node.children ?? []);
  const tag = name === "h1" ? "h2" : name;
  if (!ALLOWED_TAGS.has(tag)) return content;
  if (tag === "br") return "<br>";
  if (tag === "a") {
    const href = node.attribs?.["href"]?.trim() ?? "";
    return SAFE_HREF.test(href) ? `<a href="${escapeText(href).replace(/"/g, "&quot;")}">${content}</a>` : content;
  }
  // Table cells keep their position even when empty; other empty elements are noise.
  if (!content.trim() && tag !== "td" && tag !== "th") return content;
  return `<${tag}>${content}</${tag}>`;
}

function escapeText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
