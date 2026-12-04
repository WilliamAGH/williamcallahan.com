// @vitest-environment node
import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

it.each([
  { status: 200, media: "text/plain", diagnostic: "curl=0 HTTP=200 media=non-json" },
  { status: 200, media: "application/json", diagnostic: "curl=0 HTTP=200 media=json body=invalid" },
  {
    status: 302,
    media: "text/plain",
    diagnostic: "curl=0 HTTP=302 media=non-json body=unchecked redirect=access-login-path",
  },
  { status: 401, media: "application/json", diagnostic: "curl=22 HTTP=401 media=json" },
])(
  "refuses a Dokploy HTTP $status $media response without logging its body",
  async ({ status, media, diagnostic }) => {
    const requests: string[] = [];
    const curlHome = await mkdtemp(join(tmpdir(), "dokploy-curl-"));
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      response.writeHead(status, {
        "content-type": media,
        location: "/cdn-cgi/access/login?redirect-canary",
      });
      response.end("private-response-canary");
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      await writeFile(join(curlHome, ".curlrc"), 'location\ntrace-ascii = "-"\n');
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected local HTTP listener");
      const image = `registry.example.com/scheduler:reviewed@sha256:${"a".repeat(64)}`;
      const child = spawn("bash", ["scripts/dokploy-deploy-image.sh", image], {
        env: {
          ...process.env,
          DOKPLOY_URL: `http://127.0.0.1:${address.port}`,
          DOKPLOY_API_KEY: "key-canary",
          DOKPLOY_APPLICATION_ID: "query-canary",
          CURL_HOME: curlHome,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const [code] = await once(child, "close");
      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain(`application.one read failed: ${diagnostic}`);
      expect(stderr).not.toMatch(/private-response-canary|key-canary|query-canary|redirect-canary/);
      expect(requests).toEqual(["GET /api/application.one?applicationId=query-canary"]);
    } finally {
      server.close();
      await once(server, "close");
      await rm(curlHome, { recursive: true, force: true });
    }
  },
);

it("reuses unchanged desired deployments but submits a new identity after runtime configuration changes", async () => {
  const image = `registry.example.com/scheduler:reviewed@sha256:${"a".repeat(64)}`;
  let runtimeEnv = "AUDIOBOOKSHELF_URL=${{vault.production.AUDIOBOOKSHELF_URL}}";
  const keys: string[] = [];
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    const path = request.url?.split("?")[0];
    if (path === "/api/application.one") {
      response.end(
        JSON.stringify({
          sourceType: "docker",
          dockerImage: image,
          autoDeploy: false,
          registryId: "registry",
          username: null,
          password: null,
          registryUrl: null,
          labelsSwarm: { "otel.service.version": "reviewed" },
          env: runtimeEnv,
        }),
      );
    } else if (path === "/api/application.deploy") {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on("end", () => {
        const parsed: unknown = JSON.parse(body);
        if (
          parsed &&
          typeof parsed === "object" &&
          "idempotencyKey" in parsed &&
          typeof parsed.idempotencyKey === "string"
        ) {
          keys.push(parsed.idempotencyKey);
          response.end(JSON.stringify({ deploymentId: "deployment" }));
        } else {
          response.writeHead(400).end();
        }
      });
    } else if (path === "/api/deployment.all") {
      response.end(JSON.stringify([{ deploymentId: "deployment", status: "done" }]));
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected local HTTP listener");
  const run = async () => {
    const child = spawn("bash", ["scripts/dokploy-deploy-image.sh", image], {
      env: {
        ...process.env,
        DOKPLOY_URL: `http://127.0.0.1:${address.port}`,
        DOKPLOY_API_KEY: "fixture",
        DOKPLOY_APPLICATION_ID: "scheduler",
        GITHUB_SHA: "reviewed",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const [code] = await once(child, "close");
    assert.equal(code, 0, stderr);
  };
  try {
    await run();
    await run();
    runtimeEnv += "\nAUDIOBOOKSHELF_API_KEY=${{vault.production.AUDIOBOOKSHELF_API_KEY}}";
    await run();
    expect(keys).toHaveLength(3);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[1]);
  } finally {
    server.close();
    await once(server, "close");
  }
});
