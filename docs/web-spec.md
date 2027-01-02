# CoMinutes landing page

`apps/web` uses the Next.js App Router. The amendment to ADR 0006 D3 records this decision. `apps/web` uses no Effect.

- [criterion:WEB-DEMO-1] The sample meeting links search hits and Minutes to spoken words. The HUD pins annotations, and each device and assistant simulation enforces its displayed guardrails.
- [criterion:WEB-POLICY-1] Audio and text inference and MCP visibility change independently. The meter reports zero audio uploads under LocalOnly.
- [criterion:WEB-WAITLIST-1] The Next.js route handler at `/api/waitlist` accepts signups. A new address opts into the release topic alone. A repeat submission preserves other preferences. The form only confirms a successful response.
- [criterion:WEB-DEPLOY-1] Vercel builds `apps/web` as a Next.js app after changes to the site and its shared sources. Unrelated app, documentation and lockfile changes alone skip the build.
- [criterion:WEB-SITE-1] `next build` generates static HTML for each route. The Next.js Metadata API gives each route its own metadata. Each route includes JSON-LD. Unknown paths get a 404 page. The crawl files list each public route.
- [criterion:WEB-CONTENT-1] Each page shows the company imprint. The Plaud articles show the independence notice. Prose follows the house style and each demo card states its release status.
- [criterion:WEB-SHELL-1] The waitlist dialog holds keyboard focus and returns it on close. The chosen theme persists. Plausible loads only on the production host.
- [criterion:WEB-ROUTE-1] `apps/web/next.config.ts` removes a final slash from each path and proxies only Plausible. It sends a same-origin content security policy. Only vercel.app hosts send a noindex header.
- [criterion:WEB-GPU-1] Each scene starts as a static image. The GPU renderer loads from a client component only in the browser when WebGPU is available and motion is permitted. Frames stop off screen, in a hidden tab and after the scene settles. A GPU failure shows the static image again.
