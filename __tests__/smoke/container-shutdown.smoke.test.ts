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

import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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

  it.each(["database probe", "retry delay"])(
    "stops the web entrypoint and its child on SIGTERM during the %s",
    async (step) => {
      const appRoot = await mkdtemp(join(tmpdir(), "web-bootstrap-"));
      try {
        const bin = join(appRoot, "bin");
        await mkdir(bin);
        await Promise.all([
          writeFile(
            join(bin, "node"),
            `#!/usr/bin/env bash
if [ "$#" -ne 0 ]; then
  printf '%s\\n' NEXT_LAUNCHED
  exit 1
fi
if [ -n "\${EXTERNAL_DB_HOST:-}" ]; then
  exec "$REAL_NODE"
fi
if [ "$BLOCKED_STEP" = 'database probe' ]; then
  exec "$REAL_NODE" "$APP_ROOT/blocked.cjs"
fi
exit 1
`,
            { mode: 0o700 },
          ),
          writeFile(
            join(bin, "sleep"),
            '#!/usr/bin/env bash\nexec "$REAL_NODE" "$APP_ROOT/blocked.cjs"\n',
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
`,
          ),
        ]);
        // The image mounts these paths under /app; use the test-owned directory instead.
        const entrypoint = (await readFile("scripts/entrypoint.sh", "utf8"))
          .replace("/app/scripts/entrypoint-db-gate.sh", '"$DATABASE_GATE"')
          .replaceAll("/app/cache/s3_data", '"${APP_ROOT}/cache/s3_data"');
        const web = spawn("bash", ["-c", entrypoint, "entrypoint", "node", "next", "start"], {
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            APP_ROOT: appRoot,
            DATABASE_GATE: resolve("scripts/entrypoint-db-gate.sh"),
            REAL_NODE: process.execPath,
            BLOCKED_STEP: step,
            DATABASE_URL: "postgres://db.invalid/startup-test",
            DATABASE_STARTUP_MAX_ATTEMPTS: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let waiting: RegExpMatchArray | null = null;
        web.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
          if (!waiting) {
            waiting = stdout.match(/child waiting (\d+) (\d+)\n/);
            if (waiting && Number(waiting[2]) === web.pid) web.kill("SIGTERM");
          }
        });
        web.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        const code = await new Promise<number | null>((resolveExit, reject) => {
          web.once("error", reject);
          web.once("close", resolveExit);
        });
        expect(Number(waiting?.[2]), stdout + stderr).toBe(web.pid);
        expect(code, stdout + stderr).toBe(143);
        expect(stdout).toContain(`child stopped ${waiting?.[1]}`);
        expect(stdout).not.toContain("NEXT_LAUNCHED");
      } finally {
        await rm(appRoot, { recursive: true, force: true });
      }
    },
  );

  // The Dockerfile CMD is the governed surface here and cannot be exercised without
  // building the images, so assert it directly.
  it("keeps the real program as PID 1 in both images", async () => {
    const [web, scheduler] = await Promise.all([
      readFile("Dockerfile", "utf8"),
      readFile("scheduler/Dockerfile", "utf8"),
    ]);

    expect(web).toContain('CMD ["node", "./node_modules/next/dist/bin/next", "start"]');
    expect(scheduler).toContain('CMD ["node", "--import", "tsx", "scheduler/scheduler.ts"]');
    expect(web).not.toMatch(/^CMD .*--run/m);
    expect(scheduler).not.toMatch(/^CMD .*--run/m);
  });
});
