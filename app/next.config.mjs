// Static export only (docs/webapp.md §1.1): no server, no middleware, no route handlers.
// Security headers come from Caddy (§1.3), not from here.
/** @type {import('next').NextConfig} */
const config = {
  output: "export",
  trailingSlash: true,
  images: { unoptimized: true },
  reactStrictMode: true,
  poweredByHeader: false,
  productionBrowserSourceMaps: false,
};
export default config;
