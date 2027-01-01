// @vitest-environment node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PEER_STATUS = JSON.stringify({
  Peer: {
    nodekey1: {
      HostName: "ingress-node",
      DNSName: "ingress-node.example.test.",
      TailscaleIPs: ["100.64.9.9", "fd7a::9"],
    },
  },
});

const stub = (body: string) => `#!/usr/bin/env bash\nset -u\n${body}\n`;

interface Fixture {
  dir: string;
  bin: string;
  log: string;
  socket: string;
  socketServer: Server;
}

interface Probe {
  challenge?: string;
  uiStatus?: string;
}

async function makeFixture(probe: Probe = {}): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-tailnet-"));
  const bin = join(dir, "bin");
  const log = join(dir, "calls.log");
  const socket = join(dir, "tailscaled.sock");
  await mkdir(bin);
  await writeFile(log, "");
  const challenge =
    probe.challenge ?? "HTTP/2 401\\r\\ndocker-distribution-api-version: registry/2.0\\r\\n";
  const uiStatus = probe.uiStatus ?? "404";
  const stubs: Record<string, string> = {
    sudo: stub('[ "$1" = "-n" ] && shift\nexec "$@"'),
    tailscale: stub(
      `printf 'tailscale %s\\n' "$*" >> "$CALL_LOG"\ncase "$*" in *"status --json"*) printf '%s' "$PEER_STATUS" ;; esac`,
    ),
    tailscaled: stub("exit 0"),
    timeout: stub("exit 0"),
    iptables: stub(
      `printf 'iptables %s\\n' "$*" >> "$CALL_LOG"
case "$*" in *"-L NEXUS_TAILNET"*) printf 'pkts bytes target\\n   12   3000 DNAT\\n' ;; esac
# The masquerade rule stays installed until a delete names every argument it was inserted with, as iptables requires.
RULE_STATE="$CALL_LOG.masquerade"
RULE='-A POSTROUTING -d 100.64.9.9/32 -o tailscale0 -p tcp -m tcp --dport 8443 -j MASQUERADE'
case "$*" in
  *"-I POSTROUTING 1 -o tailscale0 -d 100.64.9.9"*) printf '%s\n' "$RULE" > "$RULE_STATE" ;;
  *"-S POSTROUTING"*)
    [ -f "$CALL_LOG.list-fails" ] && exit 4
    [ -f "$RULE_STATE" ] && cat "$RULE_STATE" ;;
  *"-D POSTROUTING"*)
    [ -f "$CALL_LOG.delete-refused" ] && exit 1
    if [ -f "$RULE_STATE" ] && [ "-t nat \${RULE/#-A/-D}" = "$*" ]; then rm "$RULE_STATE"; exit 0; fi
    exit 1 ;;
esac
exit 0`,
    ),
    ip6tables: stub(`printf 'ip6tables %s\\n' "$*" >> "$CALL_LOG"`),
    tee: stub(`printf 'tee %s\\n' "$*" >> "$CALL_LOG"\ncat >> "$CALL_LOG.hosts"`),
    sed: stub(`printf 'sed %s\\n' "$*" >> "$CALL_LOG"`),
    curl: stub(
      `printf 'curl %s\\n' "$*" >> "$CALL_LOG"
case "$*" in
  *--config*) cat >> "$CALL_LOG.stdin"; printf '{"value":"jwt-canary"}' ;;
  *--dump-header*) printf '${challenge}' ;;
  *) printf '${uiStatus}' ;;
esac`,
    ),
  };
  for (const [name, body] of Object.entries(stubs)) {
    await writeFile(join(bin, name), body);
    await chmod(join(bin, name), 0o755);
  }
  const socketServer = createServer();
  socketServer.listen(socket);
  await once(socketServer, "listening");
  return { dir, bin, log, socket, socketServer };
}

async function run(fixture: Fixture, args: string[], env: Record<string, string> = {}) {
  const child = spawn("bash", ["scripts/nexus-tailnet.sh", ...args], {
    env: {
      PATH: `${fixture.bin}:${process.env.PATH}`,
      NODE_ENV: "test",
      RUNNER_TEMP: fixture.dir,
      CALL_LOG: fixture.log,
      PEER_STATUS,
      NEXUS_TAILNET_SOCKET: fixture.socket,
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example/oidc?api-version=2",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-bearer-canary",
      GITHUB_RUN_ID: "42",
      GITHUB_JOB: "build",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const closed: unknown[] = await once(child, "close");
  const [code] = closed;
  return { code, output, calls: await readFile(fixture.log, "utf8") };
}

async function dispose(fixture: Fixture) {
  fixture.socketServer.close();
  await rm(fixture.dir, { recursive: true, force: true });
}

describe("nexus-tailnet.sh", () => {
  it("joins with the token in a file, keeps credentials out of arguments, and removes the file", async () => {
    const fixture = await makeFixture();
    try {
      const result = await run(fixture, ["join"], {
        NEXUS_TAILNET_CLIENT_ID: "client-id-value",
        NEXUS_TAILNET_AUDIENCE: "api.example/audience",
        NEXUS_TAILNET_TAGS: "tag:ci-registry",
      });
      expect(result.code).toBe(0);
      expect(result.calls).toContain(
        "--client-id=client-id-value?ephemeral=true&preauthorized=true",
      );
      expect(result.calls).toContain(`--id-token=file:${fixture.dir}/nexus-tailnet-id-token`);
      expect(result.calls).toContain("--advertise-tags=tag:ci-registry");
      expect(result.calls).toContain("--accept-dns=false");
      expect(result.calls).not.toMatch(/jwt-canary|request-bearer-canary/);
      expect(result.output).toContain("::add-mask::jwt-canary");
      await expect(readFile(join(fixture.dir, "nexus-tailnet-id-token"))).rejects.toThrow();
      const stdin = await readFile(`${fixture.log}.stdin`, "utf8");
      expect(stdin).toContain("audience=api.example%2Faudience");
      expect(stdin).toContain("Authorization: bearer request-bearer-canary");
    } finally {
      await dispose(fixture);
    }
  });

  it("names the node with a valid DNS label when the job id has underscores", async () => {
    const fixture = await makeFixture();
    try {
      const result = await run(fixture, ["join"], {
        NEXUS_TAILNET_CLIENT_ID: "client-id-value",
        NEXUS_TAILNET_AUDIENCE: "api.example/audience",
        NEXUS_TAILNET_TAGS: "tag:ci-registry",
        GITHUB_JOB: "publish_and_deploy",
        RUNNER_ARCH: "X64",
      });
      expect(result.code).toBe(0);
      expect(result.calls.match(/--hostname=\S*/)?.[0]).toBe(
        "--hostname=gh-42-publish-and-deploy-x64",
      );
    } finally {
      await dispose(fixture);
    }
  });

  it("refuses to join without a trust credential for the event", async () => {
    const fixture = await makeFixture();
    try {
      const result = await run(fixture, ["join"], {
        NEXUS_TAILNET_CLIENT_ID: "",
        NEXUS_TAILNET_AUDIENCE: "",
        NEXUS_TAILNET_TAGS: "tag:ci-registry",
      });
      expect(result.code).toBe(1);
      expect(result.output).toContain("no tailnet trust credential");
      expect(result.calls).not.toContain("tailscale up");
    } finally {
      await dispose(fixture);
    }
  });

  it("redirects only an address mapped to each registry name, so a co-hosted name keeps its route", async () => {
    const fixture = await makeFixture();
    try {
      const result = await run(fixture, [
        "redirect",
        "ingress-node",
        "registry.example.test",
        "dockerhub.example.test",
      ]);
      expect(result.code).toBe(0);
      expect(result.calls).toContain(
        "-t nat -A NEXUS_TAILNET -d 198.18.0.1 -p tcp --dport 443 -j DNAT --to-destination 100.64.9.9:8443",
      );
      expect(result.calls).toContain(
        "-t nat -A NEXUS_TAILNET -d 198.18.0.2 -p tcp --dport 443 -j DNAT --to-destination 100.64.9.9:8443",
      );
      expect(result.calls).toContain("-t nat -I OUTPUT 1 -j NEXUS_TAILNET");
      expect(result.calls).toContain("-t nat -I PREROUTING 1 -j NEXUS_TAILNET");
      expect(result.calls).toContain("-t mangle -I POSTROUTING 1 -o tailscale0");
      expect(await readFile(`${fixture.log}.hosts`, "utf8")).toBe(
        "198.18.0.1 registry.example.test # nexus-tailnet\n198.18.0.2 dockerhub.example.test # nexus-tailnet\n",
      );
      // No rule touches the shared public address, which stays routable for every other name.
      expect(result.calls).not.toMatch(/REJECT|ip6tables/);
    } finally {
      await dispose(fixture);
    }
  });

  it("maps and probes only the host name of a registry value that carries a namespace", async () => {
    const fixture = await makeFixture();
    try {
      const result = await run(fixture, [
        "redirect",
        "ingress-node",
        "registry.example.test",
        "mirror.example.test/library",
      ]);
      expect(result.code).toBe(0);
      expect(await readFile(`${fixture.log}.hosts`, "utf8")).toBe(
        "198.18.0.1 registry.example.test # nexus-tailnet\n198.18.0.2 mirror.example.test # nexus-tailnet\n",
      );
      expect(result.calls).toContain("https://mirror.example.test/v2/");
      expect(result.calls).not.toContain("/library");
    } finally {
      await dispose(fixture);
    }
  });

  it("fails when the tailnet shows no such peer", async () => {
    const fixture = await makeFixture();
    try {
      const result = await run(fixture, ["redirect", "missing-node", "registry.example.test"], {
        PEER_STATUS: '{"Peer":{}}',
      });
      expect(result.code).toBe(1);
      expect(result.output).toContain("shows no peer named missing-node");
      expect(result.calls).not.toContain("DNAT");
    } finally {
      await dispose(fixture);
    }
  }, 60_000);

  it.each([
    {
      name: "a registry that does not challenge",
      probe: { challenge: "HTTP/2 403\\r\\n" },
      message: "did not answer its registry challenge",
    },
    {
      name: "a listener that serves the UI",
      probe: { uiStatus: "200" },
      message: "served a page outside /v2",
    },
  ])("fails closed on $name", async ({ probe, message }) => {
    const fixture = await makeFixture(probe);
    try {
      const result = await run(fixture, ["redirect", "ingress-node", "registry.example.test"]);
      expect(result.code).toBe(1);
      expect(result.output).toContain(message);
    } finally {
      await dispose(fixture);
    }
  });

  it("fails cleanup when the installed masquerade rule cannot be deleted", async () => {
    const fixture = await makeFixture();
    try {
      await run(fixture, ["redirect", "ingress-node", "registry.example.test"]);
      // The listing and the delete stay consistent; only the delete is refused, as iptables does for a rule it cannot remove.
      await writeFile(`${fixture.log}.delete-refused`, "");
      const result = await run(fixture, ["leave"]);
      expect(result.code).toBe(1);
      expect(result.output).toContain("could not delete the installed masquerade rule");
      expect(result.output).not.toContain("removed the registry redirect");
      await expect(readFile(`${fixture.log}.masquerade`, "utf8")).resolves.toContain("MASQUERADE");
    } finally {
      await dispose(fixture);
    }
  });

  it("fails cleanup when the POSTROUTING listing fails while the masquerade rule remains, and still logs out", async () => {
    const fixture = await makeFixture();
    try {
      await run(fixture, ["redirect", "ingress-node", "registry.example.test"]);
      await writeFile(`${fixture.log}.list-fails`, "");
      const result = await run(fixture, ["leave"]);
      expect(result.code).toBe(1);
      expect(result.output).toContain("could not list the POSTROUTING rules");
      expect(result.output).not.toContain("removed the registry redirect");
      expect(result.calls).toContain("tailscale ");
      expect(result.calls).toContain("logout");
      await expect(readFile(`${fixture.log}.masquerade`, "utf8")).resolves.toContain("MASQUERADE");
    } finally {
      await dispose(fixture);
    }
  });

  it("removes the redirect chain and the host entries on leave and tolerates a second leave", async () => {
    const fixture = await makeFixture();
    try {
      await run(fixture, ["redirect", "ingress-node", "registry.example.test"]);
      const first = await run(fixture, ["leave"]);
      expect(first.code).toBe(0);
      expect(first.calls).toContain("sed -i /# nexus-tailnet$/d /etc/hosts");
      expect(first.calls).toContain("-t nat -X NEXUS_TAILNET");
      // The delete repeats the destination match the rule was installed with, and the rule is gone afterward.
      expect(first.calls).toContain(
        "-t nat -D POSTROUTING -d 100.64.9.9/32 -o tailscale0 -p tcp -m tcp --dport 8443 -j MASQUERADE",
      );
      await expect(readFile(`${fixture.log}.masquerade`)).rejects.toThrow();
      const second = await run(fixture, ["leave"]);
      expect(second.code).toBe(0);
    } finally {
      await dispose(fixture);
    }
  });
});
