/**
 * Smoke tests for container graceful shutdown.
 *
 * Both images run their long-running program as PID 1 so the kernel delivers
 * SIGTERM to a process that has a handler installed. Wrapping either in
 * `node --run <script>` reintroduces a fork whose parent registers no handler:
 * as PID 1 that signal is discarded and the container idles until SIGKILL.
 *
 * @fileoverview Guards the deploy-time shutdown path described in docs/ops/deployment.md.
 */

import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";

describe("Container graceful shutdown", () => {
  vi.setConfig({ testTimeout: 60000 });

  it("exits cleanly when the running scheduler receives SIGTERM", async () => {
    const scheduler = spawn("node", ["--import", "tsx", "scheduler/scheduler.ts"], {
      cwd: process.cwd(),
      env: { ...process.env, SCHEDULER_HEARTBEAT_FILE: "/tmp/scheduler-shutdown-test-heartbeat" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    const ready = new Promise<void>((resolve, reject) => {
      scheduler.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        if (stdout.includes("Setup complete")) resolve();
      });
      scheduler.on("error", reject);
      scheduler.on("exit", (code) => reject(new Error(`Scheduler exited early (code ${code})`)));
    });

    const exited = new Promise<number | null>((resolve) => {
      scheduler.on("close", (code) => resolve(code));
    });

    try {
      await ready;
      scheduler.kill("SIGTERM");

      expect(await exited).toBe(0);
      expect(stdout).toContain("SIGTERM received");
      expect(stdout).toContain("In-flight work drained; exiting");
    } finally {
      // A failed assertion or an unmet `ready` would otherwise orphan a live
      // scheduler with cron timers and an hourly heartbeat for the runner's lifetime.
      scheduler.kill("SIGKILL");
    }
  });

  it.each([
    { scenario: "hung bootstrap", stub: "exec sleep 20", failure: false },
    { scenario: "failed bootstrap", stub: "exit 1", failure: true },
  ])("writes the heartbeat and keeps running through a $scenario", async ({ stub, failure }) => {
    const workDir = await mkdtemp(join(tmpdir(), "scheduler-bootstrap-"));
    const heartbeatFile = join(workDir, "heartbeat");
    await mkdir(join(workDir, "bin"));
    await writeFile(join(workDir, "bin", "node"), `#!/usr/bin/env bash\n${stub}\n`, {
      mode: 0o700,
    });
    const scheduler = spawn(
      process.execPath,
      ["--import", "tsx", "scheduler/scheduler.ts", "--bootstrap"],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PATH: `${join(workDir, "bin")}:${process.env.PATH}`,
          SCHEDULER_HEARTBEAT_FILE: heartbeatFile,
          BOOKMARK_CRON_REFRESH_SECRET: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let exitCode: number | null | undefined;
    scheduler.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    scheduler.on("exit", (code) => {
      exitCode = code;
    });
    try {
      const expected = failure ? "[Bootstrap] Complete" : "Spawning: node --run update-data";
      for (let waited = 0; !stdout.includes(expected) && waited < 50; waited += 1) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(stdout).toContain(expected);
      expect(Date.now() - Number(await readFile(heartbeatFile, "utf8"))).toBeLessThan(120_000);
      expect(exitCode).toBeUndefined();
    } finally {
      scheduler.kill("SIGKILL");
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it.each([
    { scenario: "database probe", stop: true, scheduler: false, tcp: false, exit: 143 },
    { scenario: "retry delay", stop: true, scheduler: false, tcp: false, exit: 143 },
    { scenario: "migration query", stop: true, scheduler: true, tcp: true, exit: 143 },
    { scenario: "web ready", stop: false, scheduler: false, tcp: true, exit: 0 },
    { scenario: "scheduler ready", stop: false, scheduler: true, tcp: true, exit: 0 },
    { scenario: "missing migration", stop: false, scheduler: true, tcp: true, exit: 1 },
    { scenario: "attempt budget exhausted", stop: false, scheduler: false, tcp: false, exit: 1 },
  ])("keeps startup correct: $scenario", async ({ scenario, stop, scheduler, tcp, exit }) => {
    const appRoot = await mkdtemp(join(tmpdir(), "container-bootstrap-"));
    let connections = 0;
    const database = createServer((socket) => {
      connections += 1;
      socket.end();
    });
    try {
      database.listen(0, "127.0.0.1");
      await once(database, "listening");
      const endpoint = database.address();
      if (!endpoint || typeof endpoint === "string") throw new Error("Expected a TCP listener");

      const bin = join(appRoot, "bin");
      const postgres = join(appRoot, "node_modules/postgres");
      await Promise.all([mkdir(bin), mkdir(postgres, { recursive: true })]);
      await Promise.all([
        writeFile(
          join(bin, "node"),
          `#!/usr/bin/env bash
if [ "\${1:-}" = --input-type=module ] || [ -n "\${EXTERNAL_PRODUCTION_DB_HOST+x}" ]; then
  exec "$REAL_NODE" "$@"
fi
if [ "$#" -ne 0 ]; then
  printf 'bootstrap command: %s\\n' "$*"
  exit 0
fi
if [ "$BOOTSTRAP_CASE" = 'database probe' ]; then
  exec "$REAL_NODE" "$APP_ROOT/blocked.cjs"
fi
if [ "$REAL_TCP" = 1 ]; then
  exec "$REAL_NODE"
fi
exit 1
`,
          { mode: 0o700 },
        ),
        writeFile(
          join(bin, "sleep"),
          `#!/usr/bin/env bash
if [ "$BOOTSTRAP_CASE" = 'retry delay' ]; then
  exec "$REAL_NODE" "$APP_ROOT/blocked.cjs"
fi
printf 'retry delay: %s\\n' "$1"
`,
          { mode: 0o700 },
        ),
        writeFile(
          join(appRoot, "blocked.cjs"),
          `process.on("SIGTERM", () => {
  console.log("child stopped", process.pid);
  process.exit(0);
});
console.log("child waiting", process.pid, process.ppid);
setTimeout(() => process.exit(1), 4000);
module.exports = new Promise(() => {});
`,
        ),
        writeFile(join(postgres, "package.json"), '{"type":"module","exports":"./index.js"}'),
        writeFile(
          join(postgres, "index.js"),
          `export default function postgres() {
  const sql = async () => {
    if (process.env.BOOTSTRAP_CASE === "migration query") {
      await (await import("../../blocked.cjs")).default;
    }
    return [{ present: process.env.BOOTSTRAP_CASE !== "missing migration" }];
  };
  sql.end = async () => {};
  return sql;
}
`,
        ),
      ]);
      // The image mounts these paths under /app; use the test-owned directory instead.
      const entrypointSource = await readFile(
        scheduler ? "scheduler/entrypoint.sh" : "scripts/entrypoint.sh",
        "utf8",
      );
      const entrypoint = entrypointSource
        .replace("/app/scripts/entrypoint-db-gate.sh", '"$DATABASE_GATE"')
        .replaceAll("/app/cache/s3_data", '"${APP_ROOT}/cache/s3_data"');
      const command = scheduler
        ? ["--import", "tsx", "scheduler/scheduler.ts", "--bootstrap"]
        : ["next", "start"];
      const shell = spawn("bash", ["-c", entrypoint, "entrypoint", "node", ...command], {
        cwd: appRoot,
        env: {
          NODE_ENV: "test",
          PATH: `${bin}:${process.env.PATH}`,
          APP_ROOT: appRoot,
          DATABASE_GATE: resolvePath("scripts/entrypoint-db-gate.sh"),
          REAL_NODE: process.execPath,
          BOOTSTRAP_CASE: scenario,
          REAL_TCP: tcp ? "1" : "0",
          DATABASE_URL: `postgres://127.0.0.1:${endpoint.port}/startup-test`,
          DATABASE_STARTUP_MAX_ATTEMPTS: "3",
          DATABASE_STARTUP_RETRY_SECONDS: "2",
          AI_DEFAULT_EMBEDDING_MODEL: scheduler ? "test-model" : "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let waiting: RegExpMatchArray | null = null;
      shell.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        if (stop && !waiting) {
          waiting = stdout.match(/child waiting (\d+) (\d+)\n/);
          if (waiting && Number(waiting[2]) === shell.pid) shell.kill("SIGTERM");
        }
      });
      shell.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const closed: unknown[] = await once(shell, "close");
      const [code] = closed;
      assert.equal(connections, tcp ? 1 : 0, stdout + stderr);
      assert.equal(code, exit, stdout + stderr);
      if (stop) {
        assert.equal(Number(waiting?.[2]), shell.pid, stdout + stderr);
        expect(stdout).toContain(`child stopped ${waiting?.[1]}`);
      }
      const commands = Array.from(
        stdout.matchAll(/^bootstrap command: (.+)$/gm),
        (entry) => entry[1],
      );
      if (scenario === "web ready") expect(commands).toEqual(["next start"]);
      else if (scenario === "scheduler ready") {
        // Bootstrap is the scheduler's own first job, so the entrypoint hands PID 1 over at once.
        expect(commands).toEqual(["--import tsx scheduler/scheduler.ts --bootstrap"]);
      } else expect(commands).toEqual([]);
      if (scenario === "missing migration")
        expect(stderr).toContain("Required database migration 0024_embedding-failures is missing");
      if (scenario === "attempt budget exhausted") {
        expect(stdout.match(/Database not reachable yet \(attempt \d+\/3\)/g)).toHaveLength(3);
        expect(stdout).toContain("retry delay: 2");
        expect(stdout).toContain("Database endpoint did not become reachable in time; exiting");
      }
    } finally {
      if (database.listening) {
        const closed = once(database, "close");
        database.close();
        await closed;
      }
      await rm(appRoot, { recursive: true, force: true });
    }
  });

  // The Dockerfile CMD is the governed surface here and cannot be exercised without
  // building the images, so assert it directly.
  it("keeps the real program as PID 1 in both images", async () => {
    const [web, scheduler] = await Promise.all([
      readFile("Dockerfile", "utf8"),
      readFile("scheduler/Dockerfile", "utf8"),
    ]);

    expect(web).toContain(
      'CMD ["node", "--import", "./scripts/web-shutdown.mjs", "./node_modules/next/dist/bin/next", "start"]',
    );
    expect(scheduler).toContain(
      'CMD ["node", "--import", "tsx", "scheduler/scheduler.ts", "--bootstrap"]',
    );
    expect(web).not.toMatch(/^CMD .*--run/m);
    expect(scheduler).not.toMatch(/^CMD .*--run/m);
  });
});
