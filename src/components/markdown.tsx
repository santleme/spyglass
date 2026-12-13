import Link from "next/link";
import type { ReactNode } from "react";
import { CopyButton } from "./copy-button";
import { DocsTabs } from "./docs-tabs";

export type Block =
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "code"; lang: string; text: string }
  | { kind: "table"; header: string[]; rows: string[][] }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "paragraph"; text: string }
  | { kind: "tabs"; panels: { label: string; blocks: Block[] }[] }
  | { kind: "cards"; cards: { title: string; href: string; text: string }[] };

const BLOCK_START = /^(#{1,3} |```|\||- |\d+\. |:::)/;
const SEPARATOR_CELL = /^:?-+:?$/;

function splitRow(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}

/**
 * The Markdown used by the docs: headings, paragraphs, lists, tables, fenced code,
 * tabs (:::tabs with ::tab[Label]) and cards (:::cards with ::card[Title](href)).
 */
export function parseMarkdown(source: string): Block[] {
  return parseLines(source.split("\n"));
}

function parseLines(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
    } else if (line.startsWith(":::tabs")) {
      const panels: { label: string; lines: string[] }[] = [];
      for (i++; i < lines.length && lines[i] !== ":::"; i++) {
        const tab = /^::tab\[(.+)\]$/.exec(lines[i]);
        if (tab) panels.push({ label: tab[1], lines: [] });
        else panels.at(-1)?.lines.push(lines[i]);
      }
      i++; // closing :::
      blocks.push({ kind: "tabs", panels: panels.map((panel) => ({ label: panel.label, blocks: parseLines(panel.lines) })) });
    } else if (line.startsWith(":::cards")) {
      const cards: { title: string; href: string; text: string }[] = [];
      for (i++; i < lines.length && lines[i] !== ":::"; i++) {
        const card = /^::card\[(.+?)\]\((.+?)\)$/.exec(lines[i]);
        if (card) cards.push({ title: card[1], href: card[2], text: "" });
        else if (lines[i].trim() && cards.length) cards[cards.length - 1].text = lines[i].trim();
      }
      i++; // closing :::
      blocks.push({ kind: "cards", cards });
    } else if (line.startsWith("```")) {
      const lang = line.slice(3).trim() || "text";
      const body: string[] = [];
      for (i++; i < lines.length && !lines[i].startsWith("```"); i++) body.push(lines[i]);
      i++; // closing fence
      blocks.push({ kind: "code", lang, text: body.join("\n") });
    } else if (/^#{1,3} /.test(line)) {
      const [, hashes, text] = /^(#{1,3}) (.*)$/.exec(line) ?? [];
      blocks.push({ kind: "heading", level: hashes.length as 1 | 2 | 3, text });
      i++;
    } else if (line.startsWith("|")) {
      const rows: string[][] = [];
      for (; i < lines.length && lines[i].startsWith("|"); i++) rows.push(splitRow(lines[i]));
      const [header, ...rest] = rows;
      const body = rest.filter((row) => !row.every((cell) => SEPARATOR_CELL.test(cell)));
      blocks.push({ kind: "table", header, rows: body });
    } else if (/^(- |\d+\. )/.test(line)) {
      const ordered = /^\d/.test(line);
      const marker = ordered ? /^\d+\. / : /^- /;
      const items: string[] = [];
      for (; i < lines.length && marker.test(lines[i]); i++) items.push(lines[i].replace(marker, ""));
      blocks.push({ kind: "list", ordered, items });
    } else {
      const para: string[] = [];
      for (; i < lines.length && lines[i].trim() && !BLOCK_START.test(lines[i]); i++) para.push(lines[i]);
      blocks.push({ kind: "paragraph", text: para.join(" ") });
    }
  }
  return blocks;
}

export function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/** Inline code, **bold** and [links](url). Everything else is plain text, escaped by React. */
function inline(text: string): ReactNode[] {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)\s]+\))/).map((part, n) => {
    if (/^`.+`$/.test(part)) return <code key={n}>{part.slice(1, -1)}</code>;
    if (/^\*\*.+\*\*$/.test(part)) return <strong key={n}>{part.slice(2, -2)}</strong>;
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(part);
    if (link) return link[2].startsWith("/") ? <Link key={n} href={link[2]}>{link[1]}</Link> : <a key={n} href={link[2]}>{link[1]}</a>;
    return part;
  });
}

// Each rule has exactly one capturing group, so split() returns the matches at odd indexes.
const RULES: Record<string, { pattern: RegExp; kind: (token: string) => string }> = {
  bash: {
    pattern: /("(?:[^"\\]|\\.)*"|'[^']*'|#[^\n]*|--?[A-Za-z][\w-]*|\$\{?\w+\}?|\b(?:spyglass|npm|npx|curl|node|export|set|cd|cat|git|echo|stat|bash|sh)\b|\b\d+\b)/g,
    kind: (token) => {
      if (token[0] === '"' || token[0] === "'") return "tok-str";
      if (token[0] === "#") return "tok-com";
      if (token[0] === "-") return "tok-flag";
      if (token[0] === "$") return "tok-var";
      if (/^\d+$/.test(token)) return "tok-num";
      return "tok-cmd";
    },
  },
  json: {
    pattern: /("(?:[^"\\]|\\.)*"\s*:?|\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?\b)/g,
    kind: (token) => {
      if (token[0] === '"') return token.trimEnd().endsWith(":") ? "tok-key" : "tok-str";
      if (/^(true|false|null)$/.test(token)) return "tok-kw";
      return "tok-num";
    },
  },
  yaml: {
    pattern: /(#[^\n]*|"(?:[^"\\]|\\.)*"|^[ \t]*[\w-]+(?=:)|\b\d+\b)/gm,
    kind: (token) => {
      if (token[0] === "#") return "tok-com";
      if (token[0] === '"') return "tok-str";
      if (/^\d+$/.test(token.trim())) return "tok-num";
      return "tok-key";
    },
  },
};
RULES.sh = RULES.bash;

/** Colours the tokens of a code block. Plain text is returned unchanged. */
function highlight(code: string, lang: string): ReactNode[] {
  const rule = RULES[lang];
  if (!rule) return [code];
  return code.split(rule.pattern).map((part, n) => (n % 2 === 1 ? <span key={n} className={rule.kind(part)}>{part}</span> : part));
}

export function Markdown({ blocks }: { blocks: Block[] }) {
  return (
    <>
      {blocks.map((block, n) => {
        switch (block.kind) {
          case "heading": {
            const Heading = block.level === 1 ? "h1" : block.level === 2 ? "h2" : "h3";
            return (
              <Heading key={n} id={slugify(block.text)}>
                {inline(block.text)}
              </Heading>
            );
          }
          case "code":
            return (
              <div key={n} className="docs-code">
                <div className="docs-code-head">
                  <span>{block.lang}</span>
                  <CopyButton text={block.text} label="Copy" />
                </div>
                <pre>
                  <code>{highlight(block.text, block.lang)}</code>
                </pre>
              </div>
            );
          case "tabs":
            return (
              <DocsTabs
                key={n}
                panels={block.panels.map((panel) => ({ label: panel.label, content: <Markdown blocks={panel.blocks} /> }))}
              />
            );
          case "cards":
            return (
              <div key={n} className="docs-cards">
                {block.cards.map((card) => (
                  <Link key={card.href} href={card.href} className="docs-card">
                    <strong>{card.title}</strong>
                    <span>{card.text}</span>
                  </Link>
                ))}
              </div>
            );
          case "table":
            return (
              <div key={n} className="docs-table">
                <table>
                  <thead>
                    <tr>
                      {block.header.map((cell, c) => (
                        <th key={c}>{inline(cell)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, r) => (
                      <tr key={r}>
                        {row.map((cell, c) => (
                          <td key={c}>{inline(cell)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case "list": {
            const List = block.ordered ? "ol" : "ul";
            return (
              <List key={n}>
                {block.items.map((item, k) => (
                  <li key={k}>{inline(item)}</li>
                ))}
              </List>
            );
          }
          case "paragraph":
            return <p key={n}>{inline(block.text)}</p>;
        }
      })}
    </>
  );
}
