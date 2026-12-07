// The documentation library's frame (2026-12-02): topics on the left (a "Topics" drawer on phones), the
// article in the middle, "On this page" on the right on wide screens, Previous / Next at the bottom, and a search
// over page titles and headings. Content comes from src/docs/content.tsx; nothing is fetched at runtime.
import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import { useEffect, useState, type ReactNode } from "react";
import { DOC_GROUPS, DOC_INDEX, DOC_PAGES, type DocPageData } from "../docs/content.tsx";
import { neighbours, searchDocs } from "../lib/docs-search.ts";

function DocsSearch() {
  const [q, setQ] = useState("");
  const router = useRouter();
  const hits = searchDocs(DOC_INDEX, q);
  return (
    <div className="docs-search" role="search">
      <input
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && hits[0]) {
            setQ("");
            void router.push(hits[0].href);
          }
        }}
        placeholder="Search the docs"
        aria-label="Search the docs"
      />
      {q.trim() !== "" && (
        <ul className="docs-hits">
          {hits.length === 0 ? (
            <li className="muted">No match.</li>
          ) : (
            hits.map((h) => (
              <li key={h.href}>
                <Link href={h.href} onClick={() => setQ("")}>
                  <b>{h.title}</b>
                  {h.title !== h.page && <span>{h.page}</span>}
                </Link>
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}

function DocsNav({ current }: { current: string | null }) {
  return (
    <nav className="docs-nav" aria-label="Documentation">
      <Link href="/docs/" className={current === null ? "on" : ""} aria-current={current === null ? "page" : undefined}>
        Contents
      </Link>
      {DOC_GROUPS.map((g) => (
        <div key={g.title} className="docs-group">
          <div className="docs-group-t">{g.title}</div>
          {g.pages.map((p) => (
            <Link key={p.slug} href={`/docs/${p.slug}/`} className={current === p.slug ? "on" : ""} aria-current={current === p.slug ? "page" : undefined}>
              {p.title}
            </Link>
          ))}
        </div>
      ))}
    </nav>
  );
}

export function DocsShell({ current, title, toc, children }: { current: string | null; title: string; toc?: DocPageData["sections"]; children: ReactNode }) {
  return (
    <>
      <Head>
        <title>{`${title} · POW Markets docs`}</title>
      </Head>
      <div className="docs">
        <aside className="docs-side">
          <DocsSearch />
          <DocsNav current={current} />
        </aside>
        <details className="docs-drawer" key={current ?? "overview"}>
          <summary>Topics</summary>
          <DocsSearch />
          <DocsNav current={current} />
        </details>
        <div className="docs-main">{children}</div>
        {toc && toc.length > 1 && (
          <nav className="docs-toc" aria-label="On this page">
            <div className="docs-group-t">On this page</div>
            {toc.map((s) => (
              <a key={s.id} href={`#${s.id}`}>
                {s.title}
              </a>
            ))}
          </nav>
        )}
      </div>
    </>
  );
}

export function DocArticle({ page }: { page: DocPageData }) {
  const { prev, next } = neighbours(DOC_PAGES, page.slug);
  const group = DOC_GROUPS.find((g) => g.pages.includes(page))?.title;
  return (
    <DocsShell current={page.slug} title={page.title} toc={page.sections}>
      <article className="doc docs-article">
        {group && <div className="docs-kick">{group}</div>}
        <h1>{page.title}</h1>
        {page.lead && <p className="doc-lead">{page.lead}</p>}
        {page.sections.map((s) => (
          <section key={s.id} id={s.id} className="docs-sec">
            <h2>{s.title}</h2>
            {s.body}
          </section>
        ))}
        <nav className="docs-pn" aria-label="Previous and next">
          {prev ? (
            <Link href={`/docs/${prev.slug}/`} className="prev">
              <span>Previous</span>
              <b>{prev.title}</b>
            </Link>
          ) : (
            <span />
          )}
          {next && (
            <Link href={`/docs/${next.slug}/`} className="next">
              <span>Next</span>
              <b>{next.title}</b>
            </Link>
          )}
        </nav>
      </article>
    </DocsShell>
  );
}

/** An old URL (/about/, /faq/, ...) that moved into the docs. The static meta refresh comes from _app (redirectTo). */
export function DocRedirect({ to }: { to: string }) {
  const href = `/docs/${to}`;
  const router = useRouter();
  useEffect(() => {
    void router.replace(href);
  }, [href, router]);
  return (
    <>
      <Head>
        <title>Moved · POW Markets docs</title>
      </Head>
      <div className="empty">
        <b>This page moved to the documentation.</b>
        <Link href={href}>Go to the new page</Link>
      </div>
    </>
  );
}
