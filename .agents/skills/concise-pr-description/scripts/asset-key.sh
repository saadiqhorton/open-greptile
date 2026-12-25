# shellcheck shell=sh
# Shared default asset folder key. Source this file and call asset_key.
asset_key() {
  ak_ref=$(git symbolic-ref -q HEAD 2>/dev/null || true)
  if [ -n "$ak_ref" ]; then
    ak_identity="ref:$ak_ref"
    ak_label=${ak_ref#refs/heads/}
  else
    ak_commit=$(git rev-parse HEAD 2>/dev/null || printf unknown)
    ak_identity="detached:$ak_commit"
    ak_label="detached-${ak_commit%${ak_commit#????????}}"
  fi
  [ -n "$ak_label" ] || ak_label=branch
  ak_safe=$(printf '%s' "$ak_label" | tr -c 'A-Za-z0-9._-' '-' | sed 's/-*$//')
  ak_safe=$(printf '%.48s' "$ak_safe")
  ak_hash=$(printf '%s' "$ak_identity" | git hash-object --stdin 2>/dev/null || printf '%s' "$ak_identity" | cksum | awk '{print $1}')
  printf '%s-%.12s' "$ak_safe" "$ak_hash"
}
