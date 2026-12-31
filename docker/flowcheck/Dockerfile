# Sandbox image for Flowcheck runs. See README.md in this folder.
# One image serves three roles: entrypoint.sh runs run-flow.mjs, or driver.mjs when
# FLOWCHECK_MODE=driver, and the worker starts egress-proxy.mjs as a separate proxy
# container with `node /opt/flowcheck/egress-proxy.mjs`. The tag the worker builds carries
# the driver channel's protocol version (open-greptile-flowcheck:driver-v1, see
# src/flowcheck/sandbox/image.ts), so an image for an older channel is never reused for
# this one.
FROM mcr.microsoft.com/playwright:v1.65.1-noble

# Pinned Tailscale release, for example 1.80.3. Empty means no Tailscale.
ARG TAILSCALE_VERSION=""

ENV DEBIAN_FRONTEND=noninteractive

USER root

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      xvfb \
      xdotool \
      imagemagick \
      x11-utils \
 && rm -rf /var/lib/apt/lists/*

# Playwright is installed here so run-flow.mjs resolves it from /opt/flowcheck.
# --ignore-scripts skips the browser download; browsers come from the base image.
RUN mkdir -p /opt/flowcheck \
 && npm install --prefix /opt/flowcheck --ignore-scripts --no-audit --no-fund --omit=dev playwright@1.65.1 \
 && npm cache clean --force

RUN set -eu; \
    if [ -n "${TAILSCALE_VERSION}" ]; then \
      case "${TAILSCALE_VERSION}" in \
        *[!0-9.]*|"") echo "flowcheck: TAILSCALE_VERSION must be a dotted version number" >&2; exit 1 ;; \
      esac; \
      d="$(mktemp -d)"; \
      curl -fsSL -o "$d/ts.tgz" "https://pkgs.tailscale.com/stable/tailscale_${TAILSCALE_VERSION}_amd64.tgz"; \
      tar -xzf "$d/ts.tgz" -C "$d"; \
      cp "$d/tailscale_${TAILSCALE_VERSION}_amd64/tailscale" /usr/local/bin/tailscale; \
      cp "$d/tailscale_${TAILSCALE_VERSION}_amd64/tailscaled" /usr/local/bin/tailscaled; \
      chmod 0755 /usr/local/bin/tailscale /usr/local/bin/tailscaled; \
      rm -rf "$d"; \
    fi

COPY run-flow.mjs steps-browser.mjs steps-desktop.mjs driver.mjs egress-proxy.mjs browser-proxy.mjs /opt/flowcheck/
RUN chmod 0644 /opt/flowcheck/*.mjs

COPY entrypoint.sh /usr/local/bin/flowcheck-entrypoint
RUN chmod 0755 /usr/local/bin/flowcheck-entrypoint

# The container runs as uid 1000 on a read-only root filesystem. Only /tmp,
# /home/pwuser, /work and /evidence are writable, and the run must mount them.
RUN mkdir -p /work /evidence \
 && chown 1000:1000 /work /evidence /home/pwuser

ENV HOME=/home/pwuser \
    FLOWCHECK_DESKTOP=0

WORKDIR /work
USER 1000:1000

ENTRYPOINT ["/usr/local/bin/flowcheck-entrypoint"]
