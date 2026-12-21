import { readCloudflareContext } from "@/lib/utils/cloudflare-runtime";

const GATEWAY_PATHS = new Set(["/v1/chat/completions", "/v1/responses", "/v1/embeddings"]);

/** Workers reach the configured shared gateway through its private service binding. */
export function fetchInference(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const runtime = readCloudflareContext();
  if (!runtime.available) return fetch(input, init);

  const configuredGateway = process.env.AI_DEFAULT_OPENAI_BASE_URL?.trim();
  const target = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (
    !configuredGateway ||
    !URL.canParse(configuredGateway) ||
    target.origin !== new URL(configuredGateway).origin ||
    !GATEWAY_PATHS.has(target.pathname)
  ) {
    return fetch(input, init);
  }

  const binding = runtime.context.env.AI_GATEWAY_VPC;
  if (!binding) throw new Error("The Worker is missing its private inference gateway binding.");
  const request = new Request(input, init);
  // The authenticated tunnel terminates at the gateway's HTTP-only queue service.
  target.protocol = "http:";
  return binding.fetch(new Request(new Request(target, request), { redirect: "error" }));
}
