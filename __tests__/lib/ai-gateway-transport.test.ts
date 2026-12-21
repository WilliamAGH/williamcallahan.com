// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { callOpenAiCompatibleChatCompletions } from "@/lib/ai/openai-compatible/openai-compatible-client";
import { fetchInference } from "@/lib/ai/openai-compatible/gateway-transport";

const gateway = "https://gateway.example.test";
const contextSymbol = Symbol.for("__cloudflare-context__");

function useWorker(env: CloudflareEnv): void {
  vi.stubEnv("AI_DEFAULT_OPENAI_BASE_URL", gateway);
  vi.stubGlobal(contextSymbol, { env, cf: { colo: "SFO" }, ctx: {} });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("sends the original authenticated SDK request over the private binding", async () => {
  const privateFetch = vi.fn<(request: Request) => Promise<Response>>(async (request) => {
    expect(new URL(request.url).protocol).toBe("http:");
    expect(new URL(request.url).pathname).toBe("/v1/chat/completions");
    expect(request.redirect).toBe("error");
    expect(request.headers.get("authorization")).toBe("Bearer test-site-key");
    expect(request.headers.get("x-tier")).toBe("production-z");
    expect(request.headers.get("x-user-id")).toBe("williamcallahan.com:book-analysis:live");
    expect(await request.json()).toMatchObject({
      model: "test-model",
      messages: [{ role: "user", content: "Read this" }],
    });
    return Response.json({
      id: "example",
      choices: [{ message: { role: "assistant", content: "Done" } }],
    });
  });
  useWorker({ AI_GATEWAY_VPC: { fetch: privateFetch } });
  const reply = await callOpenAiCompatibleChatCompletions({
    baseUrl: gateway,
    apiKey: "test-site-key",
    tier: "production-z",
    workload: "williamcallahan.com:book-analysis:live",
    request: { model: "test-model", messages: [{ role: "user", content: "Read this" }] },
  });
  expect(reply.choices[0]?.message?.content).toBe("Done");
  expect(privateFetch).toHaveBeenCalledTimes(1);
});

it("does not send other endpoints through the bound service", async () => {
  const ordinaryFetch = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => new Response("ordinary"));
  const privateFetch = vi.fn<(request: Request) => Promise<Response>>();
  useWorker({ AI_GATEWAY_VPC: { fetch: privateFetch } });
  vi.stubGlobal("fetch", ordinaryFetch);
  const unrelatedOrigin = await fetchInference("https://other.example.test/v1/responses");
  const nonInferencePath = await fetchInference(`${gateway}/api/admin/logs`);
  expect(await unrelatedOrigin.text()).toBe("ordinary");
  expect(await nonInferencePath.text()).toBe("ordinary");
  expect(privateFetch).not.toHaveBeenCalled();
});

it("does not retry publicly if the Worker has no private binding", () => {
  const ordinaryFetch = vi.fn<typeof fetch>();
  useWorker({});
  vi.stubGlobal("fetch", ordinaryFetch);
  expect(() => fetchInference(`${gateway}/v1/embeddings`)).toThrow(
    "private inference gateway binding",
  );
  expect(ordinaryFetch).not.toHaveBeenCalled();
});
