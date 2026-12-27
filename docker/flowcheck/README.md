# Flowcheck sandbox image

This base image supports scripted flow sets and the interactive driver used by
agentic journeys. Scripted mode runs `run-flow.mjs` with Playwright (browser mode)
or Xvfb and xdotool (desktop mode). Driver mode runs `driver.mjs` for shell,
browser and recording commands. The base image holds no repository code or secrets.

Base image: `mcr.microsoft.com/playwright:v1.65.1-noble`, which matches the
`@playwright/test` version in the repo. Added packages: Xvfb, xdotool,
ImageMagick (`import`), x11-utils (`xdpyinfo`) and ca-certificates. Optional
Tailscale is installed only when built with a pinned version.

## Build

The worker builds this image itself when it is missing. Flowcheck → Environments also has a **Build image now** button. To build it by hand:

```sh
docker build -t open-greptile-flowcheck:driver-v2 docker/flowcheck
```

Optional Tailscale, pinned:

```sh
docker build --build-arg TAILSCALE_VERSION=<version> -t open-greptile-flowcheck:driver-v2 docker/flowcheck
```

`TAILSCALE_VERSION` takes a dotted version number. It downloads
`pkgs.tailscale.com/stable/tailscale_<version>_amd64.tgz`. When it is empty
(the default), Tailscale is not installed.

The tag identifies the driver protocol. `SANDBOX_IMAGE` now names
`open-greptile-flowcheck:driver-v2`; the missing default image was built to ready
through `SandboxImage.ensure`. An older `:local` or `:driver-v1` image does not
count as ready and is not overwritten or removed. Bump the protocol tag when an
incompatible driver-channel change is introduced. The isolated-egress cutover
requires the proxy module absent from `:driver-v1`. The base image name is also
part of environment `configHash`, so an old snapshot cannot remain current after
the cutover: the worker rebuilds it rather than retagging or mounting a shim.
The actual driver-v1 rejection is recorded in
`.data/parity-progress/evidence/snapshot-version-after.json`.

## Scripted run contract

| Mount | Purpose |
| --- | --- |
| `/work` | The checked-out head commit. The working directory. |
| `/evidence` | Screenshots, videos, captions, logs and results. Written here. |
| `/flowcheck/plan.json` | The run plan (flows, setup, seed and limits), read-only. |

In scripted mode, environment variables are the only input besides the mounts. Set `FLOWCHECK_DESKTOP=1`
for desktop flows. Set `TS_AUTHKEY` only when Tailscale is needed. The entry point
(`entrypoint.sh`) starts Xvfb when `FLOWCHECK_DESKTOP=1`, starts `tailscaled` and
`tailscale up` when `TS_AUTHKEY` is set, unsets `TS_AUTHKEY`, then runs
`node /opt/flowcheck/run-flow.mjs`.

## Driver run contract

Set `FLOWCHECK_MODE=driver` to select `node /opt/flowcheck/driver.mjs`. The worker
sends newline-delimited JSON commands on stdin and receives replies on stdout.
Commands include shell execution, browser navigation and interaction, screenshots,
and recording. The worker stops the container on cancellation or a broken channel.

Prepared environment snapshots retain installed dependencies and the home directory.
Runtime containers use writable copy-up volumes for `/work` and `/home/pwuser`,
overlay the current PR checkout, and write evidence under `/evidence`; the root
filesystem stays read-only. Build-variable values are not reattached as runtime
environment variables. Trusted setup scripts must not write credentials into
snapshot files.

## Security notes

- **No host environment inheritance.** The worker supplies explicitly selected
  sandbox variables, not its host environment. Scripted mode takes `env` values
  from repository configuration; build variables are supplied only during setup.
- **Read-only root filesystem.** `/tmp`, `/home/pwuser`, `/work` and `/evidence`
  are writable for uid 1000. Let the worker apply the mode-specific mounts:
  scripted mode uses a home tmpfs, while driver snapshots need copy-up volumes
  so their prepared home and dependencies remain available.
- **Non-root.** The image runs as uid 1000 (`USER 1000:1000`). The base image's
  own `pwuser` is uid 1001, so the image chowns `/home/pwuser` to 1000.
- **Dropped capabilities.** Run with `--cap-drop=ALL` and
  `--security-opt=no-new-privileges`.
- **Tailscale key.** The auth key is single-use and ephemeral. The node is removed
  when the run ends. The entry point unsets the key before repo code runs. Only
  pass it when the repo config names it.
- **Enforced allowlist network boundary.** Build, scripted and driver containers
  join only a managed per-run internal Docker network. A hardened proxy sidecar
  is the only container also attached to the external bridge; only it can forward
  listed HTTP and CONNECT traffic. Allowlist execution fails closed without that
  lease. `src/flowcheck/sandbox/network.ts` owns network/proxy lifecycle and cleanup,
  `egress-proxy.mjs` enforces the host list, and `browser-proxy.mjs` explicitly
  applies the managed proxy to Playwright while keeping app loopback direct.
  The physical after-probe proved direct-IP `ENETUNREACH` with proxy variables
  unset, unlisted HTTP and CONNECT 403, listed HTTP and CONNECT 200 with the owned
  marker, and Chromium through the proxy; all probe-owned containers, networks
  and temporary directories were removed
  (`.data/parity-progress/evidence/egress-enforcement-after.json`,
  `egress-allowed-browser.png`).
  Historical evidence is retained: `egress-container-before.json` proved the old
  ordinary-bridge/proxy-env-only bypass (proxy 403, direct fetch exit 0);
  `egress-boundary-before.json` was an earlier inconclusive timeout, not proof.

## Verification boundary

- The driver protocol and browser journeys have been exercised in local Docker
  fixtures, including video recording. Deterministic model fixtures are not a
  live-model quality benchmark; no live GitHub PR publication was exercised.
- Desktop mode was checked only with a stub `node`: Xvfb starts and `DISPLAY` is
  set. The real flow runner and `import` screenshots were not exercised.
- Tailscale was built at 1.80.3 and `tailscaled` runs, but no `tailscale up`
  against a live tailnet was attempted.
- The internal-network/proxy boundary is physically proven as described above,
  alongside passing lifecycle, policy, proxy and browser-proxy tests in the
  required union gate (118 files / 1,763 tests, typecheck, lint and build).
- Actual environment scheduling and snapshot building passed
  (`.data/parity-progress/evidence/observed-snapshot-build-after.json`,
  `snapshot-build-manifest.json`; root `.data/parity-real-model-proof-v5`,
  build `8c40fadc-e14b-48ca-b7b2-5d75f2d56e6a`).
  The proof installed an offline npm dependency, preserved HOME, exercised writable
  copy-up volumes, redacted the secret and left runtime secret variables empty,
  used actual network `none`, and served a BASE app returning `Not saved`.
  This is an actual build, not the earlier fake-saveBuild smoke.
- The configured OpenCode / DeepSeek V4.1 Flash model consumed that actual snapshot,
  exercised the behavioral HEAD change, grounded `Saved OpenGreptile`, stored history
  and recorded 103.8 seconds of VP9 video (`real-model-flowcheck-after.json`).
  The default scripted v2 entrypoint separately installed its offline dependency,
  launched its managed-proxy browser, clicked Save and recorded PNG/WebM evidence
  (`scripted-browser-v2-after.json`); its container and lease were removed.
- Wave 14's required gate passed 120 files / 1,801 tests, typecheck, lint and build;
  the UI suite passed 160/160. Production Docker smoke paths passed on 4319 after
  packaging the canonical sandbox context. Host build and browser startup are sequenced.
- Review cleanup races were reproduced and corrected; 64 runner/network tests and
  actual daemon probes prove cancellation stops the workload before lease release,
  and cleanup can retry after an active app endpoint has been removed.
- `run-flow.mjs`, `steps-browser.mjs` and `steps-desktop.mjs` are copied into
  the image. This README does not describe their behaviour.
