import type { ReactNode } from "react";
import { Definition } from "./definition";
import { CASE, DATA } from "./evidence";
import { LocalTime } from "./local-time";

const SOURCES = [...new Map([...DATA, ...CASE].map((item) => [item.url, item.source]))];

const COLUMNS = [
  { title: "Product", split: true, links: [["#how", "How it works"], ["#output", "Output formats"], ["#cost", "Credits"], ["#benchmark", "Benchmark"], ["#cli", "Command line"], ["/docs", "Docs"], ["#demo", "Request access"]] },
  { title: "Research", links: [["#evidence", "Why it matters"], ["https://github.com/santleme/spyglass", "Source code"]] },
];

export function SiteFooter({ logo }: { logo: ReactNode }) {
  return (
    <footer>
      <div className="wrap footer-grid">
        <div>
          <Definition id="define-footer">{logo}</Definition>
          <span className="badge">★ beta tester ★</span>
        </div>
        {COLUMNS.map((column) => (
          <nav key={column.title} aria-label={column.title} className={column.split ? "split" : undefined}>
            <h2>{column.title}</h2>
            <ul>
              {column.links.map(([href, label]) => (
                <li key={href}>
                  <a href={href}>{label}</a>
                </li>
              ))}
            </ul>
          </nav>
        ))}
        <nav className="sources" aria-label="Sources">
          <h2>Sources</h2>
          <ul>
            {SOURCES.map(([url, source]) => (
              <li key={url}>
                <a href={url}>{source}</a>
              </li>
            ))}
          </ul>
        </nav>
      </div>
      <div className="statusbar">
        <nav aria-label="Shortcuts">
          <a className="session" href="#top">[spyglass]</a>
          <a href="#how">0:how</a>
          <a href="#benchmark">1:bench</a>
          <a href="#evidence">2:evidence</a>
          <a href="#demo">3:access</a>
        </nav>
        <LocalTime />
      </div>
    </footer>
  );
}
