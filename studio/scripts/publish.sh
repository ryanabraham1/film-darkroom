#!/usr/bin/env bash
# Builds the site and puts it on the gh-pages branch, as a single commit without history.
set -euo pipefail
cd "$(dirname "$0")/.."
npm test
npm run build
source="$(git rev-parse --short HEAD)"
remote="$(git remote get-url origin)"
site="$(mktemp -d)"
trap 'rm -rf "$site"' EXIT
cp -r dist/. "$site"
touch "$site/.nojekyll"
git -C "$site" init -q -b gh-pages
git -C "$site" config user.name "$(git config user.name)"
git -C "$site" config user.email "$(git config user.email)"
git -C "$site" add -A
git -C "$site" commit -qm "Site built from $source"
git -C "$site" push -qf "$remote" gh-pages
echo "Published $source"
