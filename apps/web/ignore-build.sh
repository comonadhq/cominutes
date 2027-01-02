#!/bin/sh
# Vercel skips a build on exit 0. Missing history must not suppress a release.
base=$VERCEL_GIT_PREVIOUS_SHA
if [ -z "$base" ]; then
  if [ "$VERCEL_ENV" = preview ]; then
    base=$(git merge-base origin/main HEAD 2>/dev/null)
  fi
  base=${base:-HEAD^}
fi

cd "$(git rev-parse --show-toplevel)" || exit 1
git diff --quiet "$base" HEAD -- \
  apps/web ':(exclude)apps/web/tests' \
  packages/ui/src packages/ui/package.json \
  packages/contracts/src packages/contracts/package.json \
  assets/brand/favicon.svg \
  formal/HubHandover.tla formal/WorkerFencing.tla formal/LocalOnlyBarrier.tla \
  || exit 1
