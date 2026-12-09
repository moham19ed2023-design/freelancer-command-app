#!/usr/bin/env bash
# Validates signing secrets are configured all-or-none.
# Prints secret NAMES and presence only — never values.
set -u

names=(ANDROID_KEYSTORE_BASE64 ANDROID_KEYSTORE_PASSWORD ANDROID_KEY_ALIAS ANDROID_KEY_PASSWORD)
missing=()
present=0
for n in "${names[@]}"; do
  if [ -z "${!n:-}" ]; then
    missing+=("$n")
  else
    present=$((present + 1))
  fi
done

if [ "$present" -eq 0 ]; then
  echo "signing secrets: none configured (unsigned build)"
  exit 0
fi

if [ "${#missing[@]}" -gt 0 ]; then
  echo "::error::Partial signing secrets. Missing: ${missing[*]}. Configure all 4 or none (see docs/RELEASE_RUNBOOK.md)." >&2
  exit 1
fi

echo "signing secrets: all 4 present"
if [ -n "${GITHUB_ENV:-}" ]; then
  echo "HAVE_KEYSTORE=true" >> "$GITHUB_ENV"
fi
exit 0
