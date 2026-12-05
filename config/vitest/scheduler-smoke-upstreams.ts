import { mock } from "node:test";
import { BOOKMARKS_API_CONFIG, LOGO_SOURCES } from "../../src/lib/constants";
import { smokeLogoPng, smokeOpenGraphPage, smokeOpenGraphPng } from "./scheduler-smoke-samples";

const { API_URL, LIST_ID } = BOOKMARKS_API_CONFIG;
const googleLogoUrl = LOGO_SOURCES.google?.hd?.("fixture.example");
if (process.env.NODE_ENV !== "test" || !API_URL || !LIST_ID || !googleLogoUrl) {
  throw new Error("Scheduler smoke has no configured bookmark list or fixture logo source.");
}

const bookmarkList = new URL(`${API_URL}/lists/${LIST_ID}/bookmarks`);
const logoSource = new URL(googleLogoUrl);
const realFetch = globalThis.fetch;

// Leave bookmark fetch/authentication on HTTP; replace the favicon provider and the samples' pages.
// Refuse redirects and other network destinations, including bookmark asset routes.
mock.method(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (request.method !== "GET") throw new Error("Unexpected scheduler smoke HTTP method.");
  if (url.origin === bookmarkList.origin && url.pathname === bookmarkList.pathname) {
    return realFetch(request, { redirect: "error" });
  }
  if (url.origin === logoSource.origin && url.pathname === logoSource.pathname) {
    return Promise.resolve(
      new Response(Uint8Array.from(smokeLogoPng), {
        headers: { "Content-Type": "image/png" },
      }),
    );
  }
  const page = smokeOpenGraphPage(url);
  if (page)
    return Promise.resolve(new Response(page, { headers: { "Content-Type": "text/html" } }));
  if (url.pathname === "/og.png" && smokeOpenGraphPage(new URL("/", url))) {
    return Promise.resolve(
      new Response(Uint8Array.from(smokeOpenGraphPng), {
        headers: { "Content-Type": "image/png" },
      }),
    );
  }
  throw new Error("Unexpected scheduler smoke HTTP destination.");
});
