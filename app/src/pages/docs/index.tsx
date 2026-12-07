import Link from "next/link";
import { DocsShell } from "../../components/Docs.tsx";
import { DOC_PAGES } from "../../docs/content.tsx";

// The documentation overview: the eight pages, each with its one-line summary.
export default function DocsHome() {
  return (
    <DocsShell current={null} title="Documentation">
      <article className="doc docs-article">
        <div className="docs-kick">Documentation</div>
        <h1>POW Markets docs</h1>
        <p className="doc-lead">How markets are priced, picked and settled, and how the pieces fit together.</p>
        <div className="docs-cards">
          {DOC_PAGES.map((p) => (
            <Link key={p.slug} href={`/docs/${p.slug}/`} className="docs-card">
              <b>{p.title}</b>
              <span>{p.lead}</span>
            </Link>
          ))}
        </div>
      </article>
    </DocsShell>
  );
}
