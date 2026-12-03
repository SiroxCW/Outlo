#!/bin/bash
# Puts the website together for GitHub Pages: the pages, the files users need to add the
# repositories, and the dnf repository of the latest release. Its packages stay on GitHub
# Releases; the index sends dnf there. The newest release, also a test release, is in rpm-test,
# so a test release can be tried before it is published as the latest.
# Needs gh (with GH_TOKEN) and createrepo_c. With PAGES_ONLY=1 it leaves the dnf repository
# out and needs neither, to look at the pages on your own computer:
#   PAGES_ONLY=1 scripts/build-site.sh _site && python3 -m http.server -d _site
# Usage: build-site.sh <output folder>
set -euo pipefail
out=$1
repository=${GITHUB_REPOSITORY:-SiroxCW/Outlo}
releases=${RELEASES_URL:-https://github.com/$repository/releases}

rm -rf "$out"
mkdir -p "$out"
cp -r website/. "$out/"
# The pages show the pictures of the README and the app's own icon and font.
mkdir "$out/screenshots"
cp .github/screenshots/*.png "$out/screenshots/"
cp resources/icon.svg "$out/"
cp src/renderer/public/fonts/selawik-regular.woff2 src/renderer/public/fonts/selawik-semibold.woff2 "$out/fonts/"
cp src/renderer/public/fonts/LICENSE.txt "$out/fonts/LICENSE-Selawik.txt"
cp packaging/outlo-packages.asc packaging/outlo.repo packaging/outlo.sources "$out/"
[ -z "${PAGES_ONLY:-}" ] || exit 0

rpm_repository() {
  local tag=$1 target=$2 files
  files=$(mktemp -d)
  gh release download "$tag" --repo "$repository" --pattern '*.rpm' --dir "$files"
  mkdir -p "$out/$target"
  createrepo_c --quiet --baseurl "$releases/download/$tag/" --outputdir "$out/$target" "$files"
  rm -rf "$files"
  echo "$target: the packages of $tag"
}

# Without any release yet, the site has no repository.
if latest=$(gh release view --repo "$repository" --json tagName --jq .tagName 2>/dev/null); then
  rpm_repository "$latest" rpm
fi
newest=$(gh release list --repo "$repository" --exclude-drafts --limit 1 --json tagName --jq '.[0].tagName // empty')
if [ -n "$newest" ]; then
  if [ "$newest" = "${latest:-}" ]; then
    cp -r "$out/rpm" "$out/rpm-test"
  else
    rpm_repository "$newest" rpm-test
  fi
fi
