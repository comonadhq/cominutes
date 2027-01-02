#!/bin/sh
repository=https://github.com/comonadhq/cominutes.git
base=$VERCEL_GIT_PREVIOUS_SHA
if [ -n "$base" ]; then
  git cat-file -e "$base^{commit}" 2>/dev/null ||
    git fetch --quiet --no-tags --depth=1 "$repository" "$base" || exit 1
elif [ "$VERCEL_ENV" = preview ]; then
  base=$(git merge-base origin/main HEAD 2>/dev/null) || {
    git fetch --quiet --no-tags --depth=50 "$repository" main || exit 1
    base=$(git merge-base FETCH_HEAD HEAD) || exit 1
  }
else
  base=HEAD^
fi

script_dir=$(cd "$(dirname "$0")" && pwd) || exit 1
cd "$(git rev-parse --show-toplevel)" || exit 1
git diff --quiet "$base" HEAD -- \
  apps/web ':(exclude)apps/web/tests' api/waitlist.ts api/tsconfig.json vercel.json \
  packages/ui/src packages/ui/package.json \
  packages/contracts/src packages/contracts/package.json \
  assets/brand/favicon.svg \
  formal/HubHandover.tla formal/WorkerFencing.tla formal/LocalOnlyBarrier.tla \
  || exit 1

if ! git diff --quiet "$base" HEAD -- package.json; then
  node "$script_dir/ignore-catalog.mjs" "$base" || exit 1
fi
