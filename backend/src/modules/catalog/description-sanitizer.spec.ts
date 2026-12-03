import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sanitizeDescription } from "./description-sanitizer";
import { resanitizeDescriptions, type ResanitizeClient } from "./resanitize-descriptions";

const fixtures = JSON.parse(readFileSync(join(__dirname, "__fixtures__/scraped-descriptions.json"), "utf8")) as Record<
  "ena-creatina-micronizada-300-grs" | "bull-bar-60gr-barra-de-whey-protein-1-unid-pmhh8", string
>;

const RESIDUE = /<!--|@import|<style|<script|#ena-|:start|font-claude|class=|&nbsp;/i;

/** What the previous import sanitizer left in the database: tags dropped, comments and CSS text kept. */
const legacyImport = (value: string): string =>
  value.replace(/<\/?([a-z0-9-]+)(?:\s[^>]*)?>/gi, (tag, name: string) =>
    ["a", "br", "em", "h2", "h3", "li", "ol", "p", "strong", "ul"].includes(name.toLowerCase()) ? tag.replace(/\s[^>]*/, "") : "");

describe("sanitizeDescription on scraped fixtures", () => {
  it.each(Object.entries(fixtures))("cleans %s from source and from its stored form, idempotently", (_slug, raw) => {
    for (const input of [raw, legacyImport(raw)]) {
      const output = sanitizeDescription(input);
      expect(output).not.toMatch(RESIDUE);
      expect(output).toContain("<strong>");
      expect(sanitizeDescription(output)).toBe(output);
    }
  });

  it("keeps the real copy and its structure", () => {
    expect(sanitizeDescription(fixtures["ena-creatina-micronizada-300-grs"])).toMatch(/^<p>Creatina Micronizada de ENA[\s\S]*<strong>Modo de uso:<\/strong>[\s\S]*<\/p>$/);
    const pasted = sanitizeDescription(fixtures["bull-bar-60gr-barra-de-whey-protein-1-unid-pmhh8"]);
    expect(pasted).toMatch(/^<h2>BULL BAR[\s\S]*<ul>\n<li>/);
  });

  it("decodes entities, keeps markup characters escaped and unwraps unlisted tags", () => {
    expect(sanitizeDescription('<p>a&nbsp;&nbsp;b &amp; c &lt;script&gt; &eacute;</p><span style="x">d</span><p></p><img src=x onerror=y>'))
      .toBe("<p>a b &amp; c &lt;script&gt; é</p>d");
  });

  it("keeps only safe link targets", () => {
    expect(sanitizeDescription('<a href="https://e.com" onclick="x">a</a><a href="javascript:x">b</a>'))
      .toBe('<a href="https://e.com">a</a>b');
  });
});

describe("resanitizeDescriptions", () => {
  const dirty = "<p>Texto</p><!-- x-crm:start -->@import url(a);";
  const client = (calls: { text: string; values?: unknown[] }[]): ResanitizeClient => ({
    async query(text, values) {
      calls.push({ text, ...(values ? { values } : {}) });
      if (text.startsWith("SELECT")) {
        return { rows: [{ id: "1", slug: "dirty", description: dirty }, { id: "2", slug: "clean", description: "\n  <p>ok</p>\n" }, { id: "3", slug: "empty", description: "<style>a{}</style>" }] };
      }
      return { rows: [], rowCount: 1 };
    },
  });

  it("reports without writing on dry-run", async () => {
    const calls: { text: string }[] = [];
    const report = await resanitizeDescriptions(client(calls), { apply: false });
    expect(report).toMatchObject({ scanned: 3, changed: 1, skippedEmpty: ["empty"] });
    expect(calls[0]?.text).toBe("BEGIN READ ONLY");
    expect(calls.some((call) => call.text.startsWith("UPDATE"))).toBe(false);
  });

  it("backs up the previous values and writes only the changed descriptions", async () => {
    const backupDir = mkdtempSync(join(tmpdir(), "resanitize-"));
    const calls: { text: string; values?: unknown[] }[] = [];
    try {
      const report = await resanitizeDescriptions(client(calls), { apply: true, backupDir });
      expect(JSON.parse(readFileSync(report.backupFile!, "utf8"))).toEqual([{ id: "1", description: dirty }]);
      expect(calls.find((call) => call.text.startsWith("UPDATE"))?.values).toEqual([["1"], ["<p>Texto</p>"]]);
      expect(calls.at(-1)?.text).toBe("COMMIT");
    } finally {
      rmSync(backupDir, { recursive: true, force: true });
    }
  });
});
