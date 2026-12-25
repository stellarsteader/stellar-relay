import { headers } from "next/headers";
import Link from "next/link";
import { Brand } from "@/components/logo";
import { agentGuideFor } from "@/lib/guide";

// One guide for people and agents: this page renders src/content/agent.md, which
// text clients receive directly at /, /agent and /agent.md.

function inline(text: string, key: string) {
  return text
    .split(/(`[^`]+`)/)
    .map((part, i) =>
      part.startsWith("`") && part.endsWith("`") && part.length > 1 ? (
        <code key={`${key}-${i}`}>{part.slice(1, -1)}</code>
      ) : (
        part
      ),
    );
}

function render(markdown: string) {
  const blocks: React.ReactNode[] = [];
  const lines = markdown.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const key = `b${i}`;
    if (!line.trim()) {
      i++;
      continue;
    }
    if (line.startsWith("# ")) {
      blocks.push(<h1 key={key}>{line.slice(2)}</h1>);
      i++;
      continue;
    }
    if (line.startsWith("## ")) {
      blocks.push(<h2 key={key}>{line.slice(3)}</h2>);
      i++;
      continue;
    }
    if (line.startsWith("    ")) {
      const code: string[] = [];
      while (
        i < lines.length &&
        (lines[i].startsWith("    ") || (!lines[i].trim() && lines[i + 1]?.startsWith("    ")))
      )
        code.push(lines[i++].slice(4));
      blocks.push(<pre key={key}>{code.join("\n")}</pre>);
      continue;
    }
    if (line.startsWith("|")) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i].startsWith("|")) {
        if (!/^\|\s*-/.test(lines[i]))
          rows.push(
            lines[i]
              .split("|")
              .slice(1, -1)
              .map((cell) => cell.trim()),
          );
        i++;
      }
      const [head, ...body] = rows;
      blocks.push(
        <div className="table-wrap" key={key}>
          <table>
            <thead>
              <tr>
                {head.map((cell, c) => (
                  <th key={c}>{inline(cell, `${key}h${c}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {body.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c}>{inline(cell, `${key}${r}${c}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    if (/^(- |\d+\. )/.test(line)) {
      const ordered = /^\d+\. /.test(line);
      const items: string[] = [];
      while (i < lines.length) {
        const current = lines[i];
        if (/^(- |\d+\. )/.test(current)) items.push(current.replace(/^(- |\d+\. )/, ""));
        else if (/^ {2,3}\S/.test(current) && items.length)
          items[items.length - 1] += " " + current.trim();
        else break;
        i++;
      }
      const List = ordered ? "ol" : "ul";
      blocks.push(
        <List key={key}>
          {items.map((item, n) => (
            <li key={n}>{inline(item, `${key}${n}`)}</li>
          ))}
        </List>,
      );
      continue;
    }
    const paragraph: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#|\||- |\d+\. | {4})/.test(lines[i]))
      paragraph.push(lines[i++]);
    blocks.push(<p key={key}>{inline(paragraph.join(" "), key)}</p>);
  }
  return blocks;
}

export default async function AgentGuide() {
  const guide = agentGuideFor(await headers());
  return (
    <div className="page-shell">
      <header className="top-bar">
        <Brand href="/agent" />
        <div className="actions">
          <a href="/agent.md" className="button secondary">
            Plain text
          </a>
        </div>
      </header>
      <div className="page-scroll">
        <main className="public">
          <article className="guide">{render(guide)}</article>
        </main>
      </div>
    </div>
  );
}
