#!/bin/bash
# Builds the API into ./build. This is what `npm run build` runs.
#
# Everything is compiled into ./.build-temp and swapped in with two renames at
# the very end, so it is safe to run while the API is serving from ./build:
# the running processes keep reading a complete tree until the moment of the
# swap. A failed compile leaves ./build untouched.
#
# The last step records which commit was built (see build-stamp.sh), which is
# what lets `npm run start` skip the build when ./build is already current.
#
# One build at a time. Two builds share ./.build-temp: the second one's
# `rm -rf` deletes the first one's half-written output, which the first then
# stamps and swaps in. On 2026-12-01 the deploy that runs at boot and pm2's
# start (start.sh) built at once, and the API crashed on start with "Cannot
# find module './enums/ServiceType'". A build now waits for a running one
# (flock on ./.build.lock; macOS has no flock, so local builds run unlocked).
#
#   build.sh             always builds: a deploy builds what it just pulled
#   build.sh --if-stale  after waiting, skips when ./build is current, because
#                        the build it waited for was of the same commit
#                        (start.sh)

set -e
cd "$(dirname "$0")/.."

LOCK_FILE=./.build.lock
waited=""
if command -v flock >/dev/null; then
  [ -e "$LOCK_FILE" ] || : > "$LOCK_FILE"
  # Read-only, so a build as another user than the file's owner (a root boot
  # deploy, ec2-user's pm2) can still take the lock.
  exec 9<"$LOCK_FILE"
  if ! flock -n 9; then
    echo "Another API build is running, waiting for it to finish"
    waited=1
    if ! flock -w 1800 9; then
      echo "Still locked after 30 minutes, giving up" >&2
      exit 1
    fi
  fi
fi

if [ "${1:-}" = "--if-stale" ] && bash ./_scripts/build-stamp.sh check ./build; then
  echo "Build is current ($(cut -c1-8 ./build/.build-commit))${waited:+, the build it waited for made it}, not building again"
  exit 0
fi

rm -rf ./.build-temp ./.build-old
npx prisma generate
NODE_OPTIONS=--max-old-space-size=4096 npx tsc --outDir ./.build-temp --incremental --skipDefaultLibCheck --strictFunctionTypes
# tsc only emits .js: views, locales, the blog and reviews content ride along here.
npx ncp ./src ./.build-temp
bash ./_scripts/build-stamp.sh write ./.build-temp

if [ -d ./build ]; then
  mv ./build ./.build-old
fi
mv ./.build-temp ./build
rm -rf ./.build-old
