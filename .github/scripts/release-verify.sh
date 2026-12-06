#!/usr/bin/env bash
# Release gate used by .github/workflows/release.yml (the same script is in
# every VoiceMint SDK repository).
#
#   .github/scripts/release-verify.sh <package-version>
#
# Fails unless:
#   - the package version is semver (X.Y.Z or X.Y.Z-pre.N);
#   - when the run is for a tag, the tag is exactly v<package-version>;
#   - CHANGELOG.md has a non-empty "## <version>" section ("## 1.2.0",
#     "## [1.2.0]", "## v1.2.0" and "## 1.2.0 — 2026-12-05" all match).
#
# Writes the section to release-notes.md (the GitHub Release body) and, under
# GitHub Actions, version / tag / publish / prerelease / dist_tag to
# $GITHUB_OUTPUT. publish is true only for a tag push, or a manual run on a tag
# with dry_run=false.
#
# Run it locally before tagging:  .github/scripts/release-verify.sh 1.2.0
set -euo pipefail

version="${1:?usage: release-verify.sh <package-version>}"
changelog="${CHANGELOG:-CHANGELOG.md}"
out="${GITHUB_OUTPUT:-/dev/null}"

fail() {
  echo "::error::$*" >&2
  exit 1
}

[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] ||
  fail "package version '$version' is not semver (X.Y.Z or X.Y.Z-pre.N)"

ref_type="${GITHUB_REF_TYPE:-}"
ref_name="${GITHUB_REF_NAME:-}"
event="${GITHUB_EVENT_NAME:-local}"
dry_run="${DRY_RUN:-}"

if [[ "$ref_type" == tag ]]; then
  [[ "$ref_name" == "v$version" ]] ||
    fail "tag '$ref_name' does not match the package version $version (expected v$version)"
  tag="$ref_name"
else
  tag="v$version"
  echo "Not a tag run (${ref_type:-local} ${ref_name:-}): checking $tag; nothing will be published."
fi

[[ -f "$changelog" ]] || fail "$changelog not found"

section="$(
  awk -v v="$version" '
    /^## / {
      if (found) exit
      h = $0
      sub(/^## +/, "", h)
      gsub(/\[|\]/, "", h)
      sub(/^v/, "", h)
      split(h, parts, /[ \t]/)
      if (parts[1] == v) { found = 1; next }
    }
    found { print }
    END { if (!found) exit 1 }
  ' "$changelog"
)" || fail "$changelog has no section for $version (add a heading '## $version')"

# Drop leading blank lines; $(...) already dropped the trailing ones.
section="$(printf '%s\n' "$section" | sed '/./,$!d')"
[[ -n "${section//[[:space:]]/}" ]] || fail "the $changelog section for $version is empty"
printf '%s\n' "$section" > release-notes.md

publish=false
if [[ "$ref_type" == tag ]]; then
  if [[ "$event" == push ]]; then
    publish=true
  elif [[ "$event" == workflow_dispatch && "$dry_run" == false ]]; then
    publish=true
  fi
fi

if [[ "$version" == *-* ]]; then
  prerelease=true
  dist_tag=next
else
  prerelease=false
  dist_tag=latest
fi

{
  echo "version=$version"
  echo "tag=$tag"
  echo "publish=$publish"
  echo "prerelease=$prerelease"
  echo "dist_tag=$dist_tag"
} >> "$out"

echo "version=$version tag=$tag publish=$publish prerelease=$prerelease dist_tag=$dist_tag"
echo "--- release notes ---"
cat release-notes.md
