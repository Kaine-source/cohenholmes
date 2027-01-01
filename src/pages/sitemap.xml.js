import { getCollection } from 'astro:content';

const staticRoutes = ['/', '/blog', '/about', '/ca-builder', '/ai-governance-check', '/mcp'];

export async function GET(context) {
  const posts = (await getCollection('blog', ({ data }) => !data.draft)).sort(
    (a, b) => b.data.pubDate.valueOf() - a.data.pubDate.valueOf(),
  );

  const urls = [
    ...staticRoutes.map((path) => ({ loc: new URL(path, context.site).href })),
    ...posts.map((post) => ({
      loc: new URL(`/blog/${post.data.slug ?? post.id}`, context.site).href,
      lastmod: post.data.pubDate.toISOString().slice(0, 10),
    })),
  ];

  const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls
  .map(
    (u) =>
      `  <url>\n    <loc>${u.loc}</loc>${u.lastmod ? `\n    <lastmod>${u.lastmod}</lastmod>` : ''}\n  </url>`,
  )
  .join('\n')}
</urlset>
`;

  return new Response(body, {
    headers: { 'Content-Type': 'application/xml' },
  });
}
