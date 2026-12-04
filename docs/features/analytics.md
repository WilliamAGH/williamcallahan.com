# Analytics

`src/components/analytics/analytics.client.tsx` loads analytics asynchronously outside development. Simple Analytics and Clicky do not depend on Plausible configuration.

## Plausible

Set `NEXT_PUBLIC_PLAUSIBLE_URL` to the HTTPS origin of the Plausible instance at build time. The component takes the tracked domain from `NEXT_PUBLIC_SITE_URL`, loads `/js/script.js`, and sends events to `/api/event` on the configured origin. The Content Security Policy allows that same origin for scripts and connections. If either setting is missing or invalid, Plausible does not load.

## Retired Umami routes

`src/proxy.ts` returns `410 Gone` with `no-store` headers for `/stats`, `/stats/**`, and `/api/send`. None of these routes contacts an upstream service.

`__tests__/components/analytics/Analytics.test.tsx` covers script selection and configuration. `__tests__/lib/csp-header.test.ts` checks the emitted policy, and `__tests__/lib/cloudflare-headers.test.ts` checks the retired proxy routes.
