/**
 * Home-first placement wrapper for the williamcallahan.com Cloudflare Worker.
 *
 * Self-hosted `workerd` copies never bind `ORIGIN_LINK`, so `!env?.ORIGIN_LINK` is the
 * sole placement guard. Eligible `GET`/`HEAD` requests try `ORIGIN_LINK` first. Worker-local
 * execution takes over at once on 502/503/504 or a transport error. When home is merely slow, it
 * starts beside home after a delay and the first answer wins: canceling home then would discard
 * nearly finished work and make a slow request pay for both attempts in sequence.
 */

export const PLACEMENT_MARKER_HEADER = "x-wc-origin-placed";
const DEFAULT_HEDGE_DELAY_MS = 1_500;
// Bounds a home origin that accepted the request and then went silent while the Worker failed too.
const DEFAULT_HOME_DEADLINE_MS = 10_000;
const RETRYABLE_STATUSES = new Set([502, 503, 504]);

/**
 * @typedef {{ fetch(request: Request): Promise<Response> }} OriginLinkBinding
 * @typedef {{ readonly ORIGIN_LINK?: OriginLinkBinding }} PlacementEnv
 */

/**
 * @param {Request} request
 * @returns {boolean}
 */
export function isEligibleForOriginPlacement(request) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (request.headers.get(PLACEMENT_MARKER_HEADER) === "1") return false;
  if (request.headers.get("upgrade")?.toLowerCase() === "websocket") return false;
  const url = new URL(request.url);
  if (url.pathname === "/api/health") return false;
  if (url.pathname.startsWith("/_next/static/")) return false;
  return true;
}

/**
 * @param {Request} request
 * @template {PlacementEnv | undefined} Env
 * @template Context
 * @param {Env} env
 * @param {Context} ctx
 * @param {{ fetch(request: Request, env: Env, ctx: Context): Promise<Response> }} localHandler
 * @param {number} [hedgeDelayMs]
 * @param {number} [homeDeadlineMs]
 * @returns {Promise<Response>}
 */
export async function routeWithOriginPlacement(
  request,
  env,
  ctx,
  localHandler,
  hedgeDelayMs = DEFAULT_HEDGE_DELAY_MS,
  homeDeadlineMs = DEFAULT_HOME_DEADLINE_MS,
) {
  if (!env?.ORIGIN_LINK || !isEligibleForOriginPlacement(request)) {
    return localHandler.fetch(request, env, ctx);
  }

  const forwardedHeaders = new Headers(request.headers);
  forwardedHeaders.set(PLACEMENT_MARKER_HEADER, "1");
  const controller = new AbortController();
  const home = env.ORIGIN_LINK.fetch(
    new Request(request.url, {
      method: request.method,
      headers: forwardedHeaders,
      redirect: "manual",
      signal: controller.signal,
    }),
  ).then(
    async (response) => {
      if (!RETRYABLE_STATUSES.has(response.status)) return response;
      await response.body?.cancel().catch(() => {});
      return null;
    },
    () => null,
  );

  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {Promise<"slow">} */
  const hedgeDelay = new Promise((resolve) => {
    timer = setTimeout(() => resolve("slow"), hedgeDelayMs);
  });
  const first = await Promise.race([home, hedgeDelay]);
  clearTimeout(timer);
  if (first instanceof Response) return markPlacement(first, "home");

  const local = localHandler.fetch(request, env, ctx);
  if (first === null) return markPlacement(await local, "cloudflare");

  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let deadlineTimer;
  /** @type {Promise<null>} */
  const deadline = new Promise((resolve) => {
    deadlineTimer = setTimeout(() => resolve(null), Math.max(0, homeDeadlineMs - hedgeDelayMs));
  });
  const answer = await Promise.any([
    Promise.race([home, deadline]).then((response) => {
      if (!response) throw new Error("home did not answer");
      return { response, placement: "home" };
    }),
    local.then((response) => {
      if (response.status >= 500) throw new Error(`local answered ${response.status}`);
      return { response, placement: "cloudflare" };
    }),
  ]).catch(async () => {
    clearTimeout(deadlineTimer);
    controller.abort();
    return { response: await local, placement: "cloudflare" };
  });
  clearTimeout(deadlineTimer);
  if (answer.placement === "home") {
    void local.then((response) => response.body?.cancel()).catch(() => {});
  } else {
    controller.abort();
  }
  return markPlacement(answer.response, answer.placement);
}

/**
 * @param {Response} response
 * @param {string} placement
 * @returns {Response}
 */
function markPlacement(response, placement) {
  const headers = new Headers(response.headers);
  headers.set("x-wc-placement", placement);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
