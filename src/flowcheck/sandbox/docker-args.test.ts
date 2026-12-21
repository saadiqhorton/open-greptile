import { describe, expect, it } from "vitest";
import { buildDockerRunArgs, buildEnvFileText, type SandboxRunOptions } from "./docker-args.ts";

const base: SandboxRunOptions = {
  name: "flowcheck-run-0001",
  image: "open-greptile/flowcheck:1",
  workspace: "/srv/flowcheck/ws",
  evidenceDir: "/srv/flowcheck/evidence",
  planFile: "/srv/flowcheck/plan.json",
  envFile: "/srv/flowcheck/run.env",
  network: "none",
};

describe("buildDockerRunArgs", () => {
  it("returns the exact argv for a none-network run", () => {
    expect(buildDockerRunArgs(base)).toEqual([
      "run",
      "--rm",
      "--init",
      "--name",
      "flowcheck-run-0001",
      "--user",
      "1000:1000",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,exec,nosuid,size=512m",
      "--tmpfs",
      "/home/pwuser:rw,exec,nosuid,uid=1000,gid=1000,size=1g",
      "--env",
      "HOME=/home/pwuser",
      "--shm-size",
      "1g",
      "--memory",
      "4096m",
      "--cpus",
      "2",
      "--pids-limit",
      "512",
      "--ulimit",
      "nofile=4096:4096",
      "--workdir",
      "/work",
      "-v",
      "/srv/flowcheck/ws:/work:rw",
      "-v",
      "/srv/flowcheck/evidence:/evidence:rw",
      "-v",
      "/srv/flowcheck/plan.json:/flowcheck/plan.json:ro",
      "--env-file",
      "/srv/flowcheck/run.env",
      "--network",
      "none",
      "open-greptile/flowcheck:1",
    ]);
  });

  it("uses bridge for open network and honours resource overrides", () => {
    const args = buildDockerRunArgs({ ...base, network: "open", memoryMb: 2048, cpus: 1, pids: 256 });
    expect(args).toContain("--memory");
    expect(args[args.indexOf("--memory") + 1]).toBe("2048m");
    expect(args[args.indexOf("--cpus") + 1]).toBe("1");
    expect(args[args.indexOf("--pids-limit") + 1]).toBe("256");
    expect(args[args.indexOf("--network") + 1]).toBe("bridge");
    expect(args.some((arg) => arg.startsWith("HTTP_PROXY="))).toBe(false);
  });

  it("adds proxy env for allowlist network", () => {
    const args = buildDockerRunArgs({
      ...base,
      network: "allowlist",
      egressUrl: "http://flowcheck-egress:3128",
    });
    expect(args).toContain("HTTP_PROXY=http://flowcheck-egress:3128");
    expect(args).toContain("HTTPS_PROXY=http://flowcheck-egress:3128");
    expect(args).toContain("NO_PROXY=localhost,127.0.0.1");
    expect(args[args.indexOf("--network") + 1]).toBe("bridge");
  });

  it("requires egressUrl for allowlist network", () => {
    expect(() => buildDockerRunArgs({ ...base, network: "allowlist" })).toThrow(/egressUrl/);
    expect(() =>
      buildDockerRunArgs({ ...base, network: "allowlist", egressUrl: "https://proxy:3128" }),
    ).toThrow(/egressUrl/);
  });

  it("adds FLOWCHECK_DESKTOP only in desktop mode", () => {
    expect(buildDockerRunArgs(base)).not.toContain("FLOWCHECK_DESKTOP=1");
    const args = buildDockerRunArgs({ ...base, desktop: true });
    expect(args).toContain("FLOWCHECK_DESKTOP=1");
    expect(args[args.indexOf("FLOWCHECK_DESKTOP=1") - 1]).toBe("--env");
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
  });

  it("never emits privileged, host namespaces, docker socket or bare -e", () => {
    for (const network of ["none", "open", "allowlist"] as const) {
      const args = buildDockerRunArgs({ ...base, network, egressUrl: "http://proxy:3128", desktop: true });
      expect(args).not.toContain("--privileged");
      expect(args).not.toContain("--pid");
      expect(args).not.toContain("--ipc");
      expect(args).not.toContain("-e");
      expect(args).not.toContain("--network=host");
      expect(args).not.toContain("host");
      expect(args.some((arg) => arg.includes("docker.sock"))).toBe(false);
      expect(args[args.indexOf("--network") + 1]).not.toBe("host");
    }
  });

  it("puts the image last and passes no command", () => {
    const args = buildDockerRunArgs({ ...base, desktop: true, network: "allowlist", egressUrl: "http://proxy:3128" });
    expect(args[args.length - 1]).toBe(base.image);
    expect(args.filter((arg) => arg === base.image)).toHaveLength(1);
  });

  it("rejects an invalid image", () => {
    expect(() => buildDockerRunArgs({ ...base, image: "-bad" })).toThrow(/image/);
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
