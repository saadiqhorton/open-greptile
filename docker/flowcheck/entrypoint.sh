#!/bin/sh
set -eu

# In driver mode stdout carries only replies, so everything printed here goes to stderr.
if [ "${FLOWCHECK_MODE:-}" = "driver" ]; then
  exec 3>&1 1>&2
fi

# Optional virtual display for desktop flows (xdotool and ImageMagick import).
if [ "${FLOWCHECK_DESKTOP:-0}" = "1" ]; then
  mkdir -p /tmp/.X11-unix
  chmod 1777 /tmp/.X11-unix
  Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
  export DISPLAY=:99
  tries=0
  until xdpyinfo -display :99 >/dev/null 2>&1; do
    tries=$((tries + 1))
    if [ "$tries" -ge 50 ]; then
      echo "flowcheck: Xvfb did not start" >&2
      exit 1
    fi
    sleep 0.2
  done
fi

# Optional Tailscale, userspace networking, single-use ephemeral key.
# The socket lives in /tmp because the root filesystem is read-only.
ts_rc=0
if [ -n "${TS_AUTHKEY:-}" ] && command -v tailscaled >/dev/null 2>&1; then
  mkdir -p /tmp/tailscale
  tailscaled --tun=userspace-networking --statedir=/tmp/tailscale \
    --socket=/tmp/tailscale/tailscaled.sock >/tmp/tailscaled.log 2>&1 &
  tries=0
  until [ -S /tmp/tailscale/tailscaled.sock ]; do
    tries=$((tries + 1))
    if [ "$tries" -ge 50 ]; then
      echo "flowcheck: tailscaled did not start" >&2
      exit 1
    fi
    sleep 0.2
  done
  tailscale --socket=/tmp/tailscale/tailscaled.sock up \
    --authkey="$TS_AUTHKEY" --ephemeral --accept-routes=false --hostname=flowcheck-sandbox \
    || ts_rc=$?
fi

# Drop the key before anything from the repo runs, whether or not Tailscale came up.
unset TS_AUTHKEY
if [ "$ts_rc" -ne 0 ]; then
  echo "flowcheck: tailscale up failed" >&2
  exit "$ts_rc"
fi

if [ "${FLOWCHECK_MODE:-}" = "driver" ]; then
  exec node /opt/flowcheck/driver.mjs 1>&3 3>&-
fi

exec node /opt/flowcheck/run-flow.mjs "$@"
