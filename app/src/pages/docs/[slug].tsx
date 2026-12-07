import { DocArticle, DocRedirect } from "../../components/Docs.tsx";
import { DOC_ALIASES, DOC_PAGES, docBySlug } from "../../docs/content.tsx";

// One static page per doc, plus one per earlier small page that redirects to its section (built at export time).
export function getStaticPaths() {
  const slugs = [...DOC_PAGES.map((p) => p.slug), ...Object.keys(DOC_ALIASES)];
  return { paths: slugs.map((slug) => ({ params: { slug } })), fallback: false };
}

export function getStaticProps({ params }: { params: { slug: string } }) {
  const to = DOC_ALIASES[params.slug];
  return { props: to ? { slug: params.slug, redirectTo: `/docs/${to}` } : { slug: params.slug } };
}

export default function DocRoute({ slug }: { slug: string }) {
  const to = DOC_ALIASES[slug];
  if (to) return <DocRedirect to={to} />;
  const page = docBySlug(slug);
  return page ? <DocArticle page={page} /> : null;
}
