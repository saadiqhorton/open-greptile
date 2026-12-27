import { describe, expect, it } from "vitest";
import { buildDockerRunArgs, buildEnvFileText, type SandboxRunOptions } from "./docker-args.ts";

const base: SandboxRunOptions = {
  name: "flowcheck-run-0001",
  image: "open-greptile-flowcheck:1",
  workspace: "/srv/flowcheck/ws",
  evidenceDir: "/srv/flowcheck/evidence",
  planFile: "/srv/flowcheck/plan.json",
  envFile: "/srv/flowcheck/run.env",
  network: "none",
};

const LEASE = {
  networkName: "flowcheck-net-1b2c3d4e-5f60-4718-899a-0b1c2d3e4f50",
  egressUrl: "http://flowcheck-proxy-1b2c3d4e5f60:3128",
};

/** Every `--env` value the arguments carry, keyed by variable name. */
function env(args: string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (const [index, arg] of args.entries()) {
    if (args[index - 1] !== "--env") continue;
    const at = arg.indexOf("=");
    expect(at, `bare --env ${arg}`).toBeGreaterThan(0);
    values.set(arg.slice(0, at), arg.slice(at + 1));
  }
  return values;
}

/** The single network the arguments join; fails when the arguments name none or more than one. */
function network(args: string[]): string {
  const at = args.reduce<number[]>((all, arg, index) => (arg === "--network" ? [...all, index] : all), []);
  expect(at).toHaveLength(1);
  return args[at[0]! + 1]!;
}

const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];

describe("buildDockerRunArgs", () => {
  it("builds a hardened, nonroot, read-only sandbox that passes the image last and no command", () => {
    const args = buildDockerRunArgs(base);

    expect(args.slice(0, 2)).toEqual(["run", "--rm"]);
    expect(args).toEqual(
      expect.arrayContaining([
        "--init",
        "--user", "1000:1000",
        "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges",
        "--read-only",
        "--workdir", "/work",
        "--shm-size", "1g",
        "--ulimit", "nofile=4096:4096",
      ]),
    );
    expect(args.slice(-1)).toEqual([base.image]);
    expect(args.filter((arg) => arg === base.image)).toHaveLength(1);
    // The evidence, workspace and plan mounts are the only ones, and the plan is read-only.
    expect(args).toEqual(
      expect.arrayContaining([
        "-v", "/srv/flowcheck/ws:/work:rw",
        "-v", "/srv/flowcheck/evidence:/evidence:rw",
        "-v", "/srv/flowcheck/plan.json:/flowcheck/plan.json:ro",
        "--env-file", "/srv/flowcheck/run.env",
      ]),
    );
    expect(args.filter((arg) => arg === "-v")).toHaveLength(3);
  });

  it("honours resource overrides", () => {
    const args = buildDockerRunArgs({ ...base, memoryMb: 2048, cpus: 1, pids: 256 });

    expect(env(args).get("NODE_USE_ENV_PROXY")).toBe("0");
    expect(args[args.indexOf("--memory") + 1]).toBe("2048m");
    expect(args[args.indexOf("--cpus") + 1]).toBe("1");
    expect(args[args.indexOf("--pids-limit") + 1]).toBe("256");
  });

  it("joins only the leased internal network for an allowlist run and points the proxy at the lease", () => {
    const args = buildDockerRunArgs({ ...base, network: "allowlist", ...LEASE });

    expect(network(args)).toBe(LEASE.networkName);
    expect(args).not.toContain("bridge");
    const vars = env(args);
    // Both cases name the lease proxy: tools disagree about which one they read, and an image
    // variable in the other case must not become a second, unenforced proxy.
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
      expect(vars.get(key)).toBe(LEASE.egressUrl);
    }
    expect(vars.get("NO_PROXY")).toBe("localhost,127.0.0.1");
    expect(vars.get("no_proxy")).toBe("localhost,127.0.0.1");
    // Node 24 fetch reads the proxy from the environment only when this is set.
    expect(vars.get("NODE_USE_ENV_PROXY")).toBe("1");
  });

  it.each(["none", "open"] as const)("joins %s without any proxy and clears inherited proxy policy", (mode) => {
    const args = buildDockerRunArgs({ ...base, network: mode });

    expect(network(args)).toBe(mode === "none" ? "none" : "bridge");
    const vars = env(args);
    // Every managed variable is stated empty: a proxy baked into an old build snapshot or the
    // worker's environment cannot survive into a review that has no lease.
    for (const key of PROXY_KEYS) expect(vars.get(key)).toBe("");
    expect(vars.get("NODE_USE_ENV_PROXY")).toBe("0");
    expect([...vars.values()].some((value) => value.includes("://"))).toBe(false);
  });

  it("refuses an allowlist run without a managed internal network", () => {
    for (const networkName of [undefined, "", "bridge", "none", "host", "my-net", "flowcheck-proxy-0000"]) {
      expect(() =>
        buildDockerRunArgs({ ...base, network: "allowlist", ...LEASE, networkName }),
      ).toThrow(/managed flowcheck-net-\* networkName/);
    }
  });

  it("refuses an allowlist run without a usable proxy address", () => {
    for (const egressUrl of [undefined, "", "https://proxy:3128", "http://proxy", "http://proxy:3128/x", "http://:3128"]) {
      expect(() =>
        buildDockerRunArgs({ ...base, network: "allowlist", ...LEASE, egressUrl }),
      ).toThrow(/valid egressUrl/);
    }
  });

  it("refuses a lease on a network mode that has no proxy", () => {
    for (const mode of ["none", "open"] as const) {
      for (const lease of [{ networkName: LEASE.networkName }, { egressUrl: LEASE.egressUrl }, LEASE]) {
        expect(() => buildDockerRunArgs({ ...base, network: mode, ...lease })).toThrow(
          /only valid for the allowlist network/,
        );
      }
    }
  });

  it("places managed proxy variables after the env file so run secrets cannot override policy", () => {
    for (const options of [base, { ...base, network: "open" as const }, { ...base, network: "allowlist" as const, ...LEASE }]) {
      const args = buildDockerRunArgs(options);
      const fileIndex = args.indexOf("--env-file");
      for (const key of [...PROXY_KEYS, "NODE_USE_ENV_PROXY"]) {
        const index = args.findIndex((arg) => arg.startsWith(`${key}=`));
        expect(index).toBeGreaterThan(fileIndex);
        expect(args[index - 1]).toBe("--env");
      }
    }
  });

  it("adds FLOWCHECK_DESKTOP only in desktop mode", () => {
    expect(env(buildDockerRunArgs(base)).has("FLOWCHECK_DESKTOP")).toBe(false);
    expect(env(buildDockerRunArgs({ ...base, desktop: true })).get("FLOWCHECK_DESKTOP")).toBe("1");
  });

  it("rejects a bad container name", () => {
    expect(() => buildDockerRunArgs({ ...base, name: "run-0001" })).toThrow(/name/);
    expect(() => buildDockerRunArgs({ ...base, name: "flowcheck-AB" })).toThrow(/name/);
    expect(() => buildDockerRunArgs({ ...base, name: "flowcheck-run; rm" })).toThrow(/name/);
  });

  it("rejects a mount path containing a colon", () => {
    expect(() => buildDockerRunArgs({ ...base, workspace: "/srv/flowcheck:evil" })).toThrow(/workspace/);
    expect(() => buildDockerRunArgs({ ...base, evidenceDir: "/srv/a,b" })).toThrow(/evidenceDir/);
  });

  it("rejects relative mount paths", () => {
    expect(() => buildDockerRunArgs({ ...base, planFile: "plan.json" })).toThrow(/planFile/);
    expect(() => buildDockerRunArgs({ ...base, envFile: "run.env" })).toThrow(/envFile/);
  });

  it("never emits privileged, host namespaces, the docker socket or an unvalidated lease", () => {
    const modes = [
      { ...base },
      { ...base, network: "open" as const },
      { ...base, network: "allowlist" as const, ...LEASE },
    ];
    for (const options of modes) {
      const args = buildDockerRunArgs({ ...options, desktop: true });
      expect(args).not.toContain("--privileged");
      expect(args).not.toContain("--pid");
      expect(args).not.toContain("--ipc");
      expect(args).not.toContain("--network=host");
      expect(args.some((arg) => arg === "host" || arg.includes("docker.sock"))).toBe(false);
    }
  });

  it("rejects an invalid image", () => {
    expect(() => buildDockerRunArgs({ ...base, image: "-bad" })).toThrow(/image/);
    expect(() => buildDockerRunArgs({ ...base, image: "bad image" })).toThrow(/image/);
  });
});

describe("buildEnvFileText", () => {
  it("writes KEY=VALUE lines", () => {
    expect(buildEnvFileText({ FOO: "bar", FLOWCHECK_TOKEN_2: "a=b c" })).toBe("FOO=bar\nFLOWCHECK_TOKEN_2=a=b c\n");
  });

  it("returns an empty string for no entries", () => {
    expect(buildEnvFileText({})).toBe("");
  });

  it("rejects a newline in a value", () => {
    expect(() => buildEnvFileText({ FOO: "a\nB=c" })).toThrow();
    expect(() => buildEnvFileText({ FOO: "a\rb" })).toThrow();
  });

  it("rejects a NUL in a value", () => {
    expect(() => buildEnvFileText({ FOO: "a\0b" })).toThrow();
  });

  it("rejects an invalid key", () => {
    expect(() => buildEnvFileText({ "lower": "x" })).toThrow();
    expect(() => buildEnvFileText({ "1BAD": "x" })).toThrow();
    expect(() => buildEnvFileText({ "A-B": "x" })).toThrow();
    expect(() => buildEnvFileText({ ["A".repeat(65)]: "x" })).toThrow();
  });
});
