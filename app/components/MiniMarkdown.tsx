// Small, safe markdown for AI answers: paragraphs, **bold**, `code`, bullet / numbered lists, ### headings and tables.
// Builds React elements (no HTML strings), so nothing in the text can run as markup.
import { Fragment, type ReactNode } from "react";

function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0, m: RegExpExecArray | null, i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    out.push(t.startsWith("**") ? <strong key={`${key}-${i++}`} className="font-semibold">{t.slice(2, -2)}</strong> : <code key={`${key}-${i++}`} className="rounded bg-paper-sunk px-1 py-px text-[12.5px]">{t.slice(1, -1)}</code>);
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
const isSep = (line: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
const numeric = (s: string) => /^[₹\-+]?[\d,.]+\s*%?$/.test(s.replace(/\*\*/g, ""));

export function MiniMarkdown({ text }: { text: string }) {
  const lines = text.replace(/\r/g, "").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0, k = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    // Table
    if (line.includes("|") && i + 1 < lines.length && isSep(lines[i + 1])) {
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(cells(lines[i++]));
      const right = head.map((_, c) => rows.length > 0 && rows.every((r) => !r[c] || numeric(r[c])));
      blocks.push(
        <div key={k++} className="my-2 overflow-x-auto rounded-xl border border-rule">
          <table className="w-full text-[13px]">
            <thead className="bg-paper text-left text-[11.5px] uppercase tracking-wide text-ink-faint">
              <tr>{head.map((h, c) => <th key={c} className={`whitespace-nowrap px-3 py-2 font-semibold ${right[c] ? "text-right" : ""}`}>{inline(h, `h${c}`)}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {rows.map((r, ri) => <tr key={ri}>{head.map((_, c) => <td key={c} className={`px-3 py-2 ${right[c] ? "num text-right" : ""}`}>{inline(r[c] ?? "", `c${ri}-${c}`)}</td>)}</tr>)}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    // Lists
    const bullet = /^\s*[-*•]\s+/;
    const numbered = /^\s*\d+[.)]\s+/;
    if (bullet.test(line) || numbered.test(line)) {
      const ordered = numbered.test(line);
      const items: string[] = [];
      while (i < lines.length && (ordered ? numbered : bullet).test(lines[i])) items.push(lines[i++].replace(ordered ? numbered : bullet, ""));
      const L = ordered ? "ol" : "ul";
      blocks.push(<L key={k++} className={`my-1.5 space-y-1 pl-5 ${ordered ? "list-decimal" : "list-disc"}`}>{items.map((t, j) => <li key={j}>{inline(t, `l${k}-${j}`)}</li>)}</L>);
      continue;
    }
    // Heading
    const h = line.match(/^#{1,4}\s+(.*)$/);
    if (h) { blocks.push(<p key={k++} className="mt-3 mb-1 font-semibold">{inline(h[1], `t${k}`)}</p>); i++; continue; }
    // Paragraph
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !lines[i].includes("|") && !bullet.test(lines[i]) && !numbered.test(lines[i]) && !/^#{1,4}\s/.test(lines[i])) para.push(lines[i++]);
    if (!para.length) { para.push(lines[i++]); }
    blocks.push(<p key={k++} className="my-1.5">{para.map((p, j) => <Fragment key={j}>{j > 0 && <br />}{inline(p, `p${k}-${j}`)}</Fragment>)}</p>);
  }
  return <div className="leading-relaxed">{blocks}</div>;
}
