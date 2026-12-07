// Plain document pages (About, How it works, FAQ, Terms, Privacy): one column, headings, short paragraphs.
import Head from "next/head";
import type { ReactNode } from "react";

export const CONTACT_EMAIL = "hello@pow.markets";

/** The contact line on Terms and Privacy (only there). */
export function Contact() {
  return <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>;
}

export function DocPage({ title, lead, draft, children }: { title: string; lead?: ReactNode; draft?: string; children: ReactNode }) {
  return (
    <>
      <Head>
        <title>{`${title} · POW Markets`}</title>
      </Head>
      <article className="doc">
        <h1>{title}</h1>
        {draft && <p className="doc-draft">Draft · effective {draft}</p>}
        {lead && <p className="doc-lead">{lead}</p>}
        {children}
      </article>
    </>
  );
}
