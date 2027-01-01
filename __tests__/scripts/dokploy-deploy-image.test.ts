// @vitest-environment node
import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  {
    status: 401,
    media: "application/json",
    diagnostic: "curl=0 HTTP=401 media=json body=unclassified-refusal",
  },
  {
    status: 401,
    media: "application/json",
    body: '{"message":"Unauthorized"}',
    diagnostic: "curl=0 HTTP=401 media=json body=standard-auth-refusal",
  },
  {
    status: 401,
    media: "application/json",
    body: '{"message":"Unauthorized"}',
    truncated: true,
    diagnostic: "curl=18 HTTP=401 media=json body=unclassified-refusal",
  },
  {
    status: 401,
    media: "application/json",
    body: '{"message":"Unauthorized"}\0',
    diagnostic: "curl=0 HTTP=401 media=json body=unclassified-refusal",
  },
  {
    status: 401,
    media: "application/json",
    body: '{"message":"Unauthorized","private":"private-response-canary"}',
    diagnostic: "curl=0 HTTP=401 media=json body=unclassified-refusal",
  },
])(
  "refuses a Dokploy HTTP $status $media response without logging its body",
  async ({ status, media, diagnostic, body, truncated }) => {
    const requests: string[] = [];
    const curlHome = await mkdtemp(join(tmpdir(), "dokploy-curl-"));
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      if (truncated && body) response.setHeader("content-length", Buffer.byteLength(body) + 1);
      response.writeHead(status, {
        "content-type": media,
        location: "/cdn-cgi/access/login?redirect-canary",
      });
      response.end(body ?? "private-response-canary");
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
          PATH: process.env.PATH,
          HOME: curlHome,
          NODE_ENV: "test",
          DOKPLOY_URL: `http://127.0.0.1:${address.port}`,
          CF_ACCESS_CLIENT_ID: "",
          CF_ACCESS_CLIENT_SECRET: "",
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
      const closed: unknown[] = await once(child, "close");
      const [code] = closed;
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

it("sends the complete Access identity only on HTTPS and never follows a write redirect", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "dokploy-access-"));
  const callLog = join(fixture, "calls");
  const image = `registry.example.com/scheduler:reviewed@sha256:${"a".repeat(64)}`;
  try {
    await writeFile(
      join(fixture, "curl"),
      `#!/usr/bin/env bash
set -eu
printf '%s\\n' CALL "$@" >> "$CALL_LOG"
while IFS= read -r header; do printf '%s\\n' "$header"; done >> "$CALL_LOG"
case "\${!#}" in
  *application.one*) printf '%s\\n200\\tapplication/json\\t\\t%s' "$APPLICATION" "\${#APPLICATION}" ;;
  *application.update*) printf '%s\\n200' "$UPDATE_REPLY" ;;
  *application.deploy*)
    if [[ -n "$REDIRECT" ]]; then printf 'private-body-canary\\n302';
    else printf '{"deploymentId":"deployment"}\\n200'; fi ;;
  *deployment.all*) printf '[{"deploymentId":"deployment","status":"done"}]\\n200\\tapplication/json\\t\\t47' ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o700 },
    );
    const run = async (overrides: Record<string, string>, update = false) => {
      await writeFile(callLog, "");
      const command =
        'source scripts/dokploy-get.sh; dokploy_select_application; exec bash scripts/dokploy-deploy-image.sh "$1"';
      const child = spawn("bash", ["-ec", command, "fixture", image], {
        env: {
          NODE_ENV: "test",
          PATH: `${fixture}:${process.env.PATH}`,
          HOME: fixture,
          CALL_LOG: callLog,
          REDIRECT: "",
          UPDATE_REPLY: "true",
          DOKPLOY_URL: "https://dokploy.example.test",
          DOKPLOY_ACCESS_ORIGIN: "https://dokploy.example.test",
          DOKPLOY_API_KEY: "dokploy-key-canary",
          CF_ACCESS_CLIENT_ID: "access-id-canary",
          CF_ACCESS_CLIENT_SECRET: "access-secret-canary",
          DEPLOY_IMAGE_KIND: "scheduler",
          DOKPLOY_WEB_APPLICATION_ID: "",
          DOKPLOY_SCHEDULER_APPLICATION_ID: "scheduler",
          GITHUB_SHA: "reviewed",
          APPLICATION: JSON.stringify({
            applicationId: "scheduler",
            sourceType: "docker",
            dockerImage: update ? image.replace(/a{64}$/, "b".repeat(64)) : image,
            autoDeploy: false,
            registryId: "registry",
            labelsSwarm: { "otel.service.version": "reviewed" },
          }),
          ...overrides,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (chunk: Buffer) => {
          output += chunk.toString();
        });
      }
      const closed: unknown[] = await once(child, "close");
      const [code] = closed;
      expect(output).not.toMatch(
        /access-(id|secret)-canary|dokploy-key-canary|private-body-canary/,
      );
      const recordedCalls = await readFile(callLog, "utf8");
      return { code, output, calls: recordedCalls.split("CALL\n").filter(Boolean) };
    };
    const success = await run({});
    assert.equal(success.code, 0, success.output);
    expect(success.calls).toHaveLength(3);
    for (const call of success.calls) {
      expect(call.startsWith("-q\n")).toBe(true);
      const headers = call.split("\n").filter((line) => /^(CF-Access-|x-api-key:)/.test(line));
      expect(headers).toEqual([
        "x-api-key: dokploy-key-canary",
        "CF-Access-Client-Id: access-id-canary",
        "CF-Access-Client-Secret: access-secret-canary",
      ]);
      expect(call.replace(headers.join("\n"), "")).not.toMatch(
        /canary|(?:^|\n)(?:--location|-L)\n/,
      );
    }
    const invalidEnvironments: Record<string, string>[] = [
      { CF_ACCESS_CLIENT_ID: "" },
      { CF_ACCESS_CLIENT_SECRET: "" },
      { DOKPLOY_URL: "http://127.0.0.1:9" },
      { DOKPLOY_URL: "https://dokploy.example.test@other.example.test" },
      { DOKPLOY_URL: "https://other.example.test" },
      { DEPLOY_IMAGE_KIND: "web" },
    ];
    for (const invalid of invalidEnvironments) {
      const result = await run(invalid);
      expect(result.code).toBe(1);
      expect(result.calls).toEqual([]);
    }
    const redirected = await run({ REDIRECT: "true" });
    expect(redirected.code).toBe(1);
    expect(redirected.output).toContain("Dokploy application.deploy write failed: curl=0 HTTP=302");
    expect(redirected.calls).toHaveLength(2);
    const wrongApp = await run({ DOKPLOY_SCHEDULER_APPLICATION_ID: "different-app" });
    expect(wrongApp.code).toBe(1);
    expect(wrongApp.calls).toHaveLength(1);
    const unacknowledged = await run({ UPDATE_REPLY: "false" }, true);
    expect(unacknowledged.code).toBe(1);
    expect(unacknowledged.output).toContain("did not acknowledge the application update");
    expect(unacknowledged.calls).toHaveLength(2);
    const acknowledged = await run({}, true);
    expect(acknowledged.code).toBe(0);
    expect(acknowledged.calls).toHaveLength(4);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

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
          applicationId: "scheduler",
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
  const run = async (runAttempt = "1", runId = "100") => {
    const child = spawn("bash", ["scripts/dokploy-deploy-image.sh", image], {
      env: {
        ...process.env,
        DOKPLOY_URL: `http://127.0.0.1:${address.port}`,
        CF_ACCESS_CLIENT_ID: "",
        CF_ACCESS_CLIENT_SECRET: "",
        DOKPLOY_API_KEY: "fixture",
        DOKPLOY_APPLICATION_ID: "scheduler",
        GITHUB_SHA: "reviewed",
        GITHUB_RUN_ID: runId,
        GITHUB_RUN_ATTEMPT: runAttempt,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const closed: unknown[] = await once(child, "close");
    const [code] = closed;
    assert.equal(code, 0, stderr);
  };
  try {
    await run();
    await run();
    runtimeEnv += "\nAUDIOBOOKSHELF_API_KEY=${{vault.production.AUDIOBOOKSHELF_API_KEY}}";
    await run();
    await run("2");
    await run("1", "101");
    expect(keys).toHaveLength(5);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[1]);
    expect(keys[3]).not.toBe(keys[2]);
    expect(keys[4]).not.toBe(keys[2]);
    expect(keys[4]).not.toBe(keys[3]);
  } finally {
    server.close();
    await once(server, "close");
  }
});

it("sends the Access identity to a protected site's release probe and never to a public one", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "dokploy-probe-"));
  const callLog = join(fixture, "calls");
  const image = `registry.example.com/web:reviewed@sha256:${"a".repeat(64)}`;
  try {
    await writeFile(
      join(fixture, "curl"),
      `#!/usr/bin/env bash
set -eu
printf '%s\\n' CALL "$@" >> "$CALL_LOG"
headers="$(cat)"
printf '%s\\n' "$headers" >> "$CALL_LOG"
case "\${!#}" in
  *application.one*) printf '%s\\n200\\tapplication/json\\t\\t%s' "$APPLICATION" "\${#APPLICATION}" ;;
  *application.deploy*) printf '{"deploymentId":"deployment"}\\n200' ;;
  *deployment.all*) printf '[{"deploymentId":"deployment","status":"done"}]\\n200\\tapplication/json\\t\\t47' ;;
  *release-probe=*)
    if [[ "$ACCESS_REQUIRED" == true && "$headers" != *"CF-Access-Client-Secret: access-secret-canary"* ]]; then exit 22; fi
    printf '<script src="/_next/static/chunk.js?dpl=abc1234"></script>' ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o700 },
    );
    await writeFile(join(fixture, "sleep"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o700 });
    const run = async (site: string, overrides: Record<string, string>) => {
      await writeFile(callLog, "");
      const command =
        'source scripts/dokploy-get.sh; dokploy_select_application; exec bash scripts/dokploy-deploy-image.sh "$1" "$2" abc1234';
      const child = spawn("bash", ["-ec", command, "fixture", image, site], {
        env: {
          NODE_ENV: "test",
          PATH: `${fixture}:${process.env.PATH}`,
          HOME: fixture,
          CALL_LOG: callLog,
          ACCESS_REQUIRED: "false",
          RELEASE_PROBE_ACCESS: "",
          DOKPLOY_URL: "https://dokploy.example.test",
          DOKPLOY_ACCESS_ORIGIN: "https://dokploy.example.test",
          DOKPLOY_API_KEY: "dokploy-key-canary",
          CF_ACCESS_CLIENT_ID: "access-id-canary",
          CF_ACCESS_CLIENT_SECRET: "access-secret-canary",
          DEPLOY_IMAGE_KIND: "web",
          DOKPLOY_WEB_APPLICATION_ID: "web",
          DOKPLOY_SCHEDULER_APPLICATION_ID: "",
          GITHUB_SHA: "reviewed",
          APPLICATION: JSON.stringify({
            applicationId: "web",
            sourceType: "docker",
            dockerImage: image,
            autoDeploy: false,
            registryId: "registry",
            labelsSwarm: { "otel.service.version": "reviewed" },
          }),
          ...overrides,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (chunk: Buffer) => {
          output += chunk.toString();
        });
      }
      const closed: unknown[] = await once(child, "close");
      const [code] = closed;
      expect(output).not.toMatch(/access-(id|secret)-canary|dokploy-key-canary/);
      const rawCallLog = await readFile(callLog, "utf8");
      const calls = rawCallLog.split("CALL\n").filter(Boolean);
      return { code, output, probes: calls.filter((call) => call.includes("release-probe=")) };
    };

    const protectedSite = await run("https://dev.example.test", {
      ACCESS_REQUIRED: "true",
      RELEASE_PROBE_ACCESS: "true",
    });
    assert.equal(protectedSite.code, 0, protectedSite.output);
    expect(protectedSite.probes.length).toBeGreaterThan(0);
    for (const probe of protectedSite.probes) {
      expect(probe).toContain(
        "CF-Access-Client-Id: access-id-canary\nCF-Access-Client-Secret: access-secret-canary",
      );
      // Arguments are logged before the stdin headers; the secret must not be among them.
      expect(probe.slice(0, probe.indexOf("release-probe="))).not.toContain("canary");
    }

    const publicSite = await run("https://www.example.test", {});
    assert.equal(publicSite.code, 0, publicSite.output);
    for (const probe of publicSite.probes) {
      expect(probe).not.toContain("canary");
    }
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
