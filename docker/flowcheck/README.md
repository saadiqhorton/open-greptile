# Flowcheck sandbox image

This image runs one Flowcheck flow set for a pull request. The worker starts it with
the PR's head commit mounted as the repo, installs and starts the app, seeds
data, and runs each flow in Playwright (browser mode) or Xvfb with xdotool
(desktop mode). The entry point is `run-flow.mjs`, which writes results and
evidence. The image itself holds no secrets and no repo code.

Base image: `mcr.microsoft.com/playwright:v1.65.1-noble`, which matches the
`@playwright/test` version in the repo. Added packages: Xvfb, xdotool,
ImageMagick (`import`), x11-utils (`xdpyinfo`) and ca-certificates. Optional
Tailscale is installed only when built with a pinned version.

## Build

The worker builds this image itself the first time flows run, and Settings → Flowcheck sandbox has a **Build image now** button. To build it by hand instead:

```sh
docker build -t open-greptile-flowcheck:local docker/flowcheck
```

Optional Tailscale, pinned:

```sh
docker build --build-arg TAILSCALE_VERSION=<version> -t open-greptile-flowcheck:local docker/flowcheck
```

`TAILSCALE_VERSION` takes a dotted version number. It downloads
`pkgs.tailscale.com/stable/tailscale_<version>_amd64.tgz`. When it is empty
(the default), Tailscale is not installed.

## Run contract

| Mount | Purpose |
| --- | --- |
| `/work` | The checked-out head commit. The working directory. |
| `/evidence` | Screenshots, videos, captions, logs and results. Written here. |
| `/flowcheck/plan.json` | The run plan (flows, setup, seed and limits), read-only. |

Environment variables are the only input besides the mounts. Set `FLOWCHECK_DESKTOP=1`
for desktop flows. Set `TS_AUTHKEY` only when Tailscale is needed. The entry point
(`entrypoint.sh`) starts Xvfb when `FLOWCHECK_DESKTOP=1`, starts `tailscaled` and
`tailscale up` when `TS_AUTHKEY` is set, unsets `TS_AUTHKEY`, then runs
`node /opt/flowcheck/run-flow.mjs`.

## Security notes

- **No host environment.** The worker passes only the `env` values from the repo
  config, in an env file. Nothing from the host environment is inherited.
- **Read-only root filesystem.** Only `/tmp`, `/home/pwuser`, `/work` and
  `/evidence` are writable. Run with `--read-only`, `--tmpfs /tmp` and
  `--tmpfs /home/pwuser:uid=1000,gid=1000,mode=0700`. Without the uid option the
  tmpfs is root-owned and not writable by uid 1000. `/work` and `/evidence` must
  be mounted writable by uid 1000.
- **Non-root.** The image runs as uid 1000 (`USER 1000:1000`). The base image's
  own `pwuser` is uid 1001, so the image chowns `/home/pwuser` to 1000.
- **Dropped capabilities.** Run with `--cap-drop=ALL` and
  `--security-opt=no-new-privileges`.
- **Tailscale key.** The auth key is single-use and ephemeral. The node is removed
  when the run ends. The entry point unsets the key before repo code runs. Only
  pass it when the repo config names it.
- **Allowlist network mode is best effort.** The egress allowlist depends on the
  proxy environment variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`) that the
  worker sets. Code that ignores those variables can reach hosts outside the
  allowlist. Treat the allowlist as a guard, not a hard boundary.

## Not verified here

- The image has not been run against a real PR or a real flow set.
- Desktop mode was checked only with a stub `node`: Xvfb starts and `DISPLAY` is
  set. The real flow runner and `import` screenshots were not exercised.
- Tailscale was built at 1.80.3 and `tailscaled` runs, but no `tailscale up`
  against a live tailnet was attempted.
- The allowlist network mode is not tested.
- `run-flow.mjs`, `steps-browser.mjs` and `steps-desktop.mjs` are copied into
  the image. This README does not describe their behaviour.
