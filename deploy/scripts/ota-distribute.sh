#!/usr/bin/env bash
# Separate, repeatable transport. No release writes, no signing key, no public-tree publication.
set -euo pipefail
if [[ -z ${BERRY_OTA_MIRROR_KEY:-} || -z ${BERRY_OTA_MIRROR_HOST:-} ]]; then
  echo 'Mirror SSH not configured. The independent verifier pulls signed releases.'
  exit 0
fi
umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
printf '%s\n' "$BERRY_OTA_MIRROR_KEY" > "$work/key"
unset BERRY_OTA_MIRROR_KEY
if [[ -n ${BERRY_OTA_KNOWN_HOSTS:-} ]]; then
  printf '%s\n' "$BERRY_OTA_KNOWN_HOSTS" > "$work/hosts"
else
  echo '::warning::Set BERRY_OTA_KNOWN_HOSTS to pin the mirror host. Using first-use SSH trust.'
fi
python3 deploy/scripts/ota-distribute.py "$work"
