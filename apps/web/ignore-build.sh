#!/bin/sh
base=$VERCEL_GIT_PREVIOUS_SHA
if [ -n "$base" ]; then
  git cat-file -e "$base^{commit}" 2>/dev/null ||
    git fetch --quiet --no-tags --depth=1 origin "$base" || exit 1
elif [ "$VERCEL_ENV" = preview ]; then
  base=$(git merge-base origin/main HEAD 2>/dev/null) || {
    git fetch --quiet --no-tags --depth=50 origin main || exit 1
    base=$(git merge-base FETCH_HEAD HEAD) || exit 1
  }
else
  base=HEAD^
fi

cd "$(git rev-parse --show-toplevel)" || exit 1
git diff --quiet "$base" HEAD -- \
  apps/web ':(exclude)apps/web/tests' \
  packages/ui/src packages/ui/package.json \
  packages/contracts/src packages/contracts/package.json \
  assets/brand/favicon.svg \
  formal/HubHandover.tla formal/WorkerFencing.tla formal/LocalOnlyBarrier.tla \
  || exit 1
