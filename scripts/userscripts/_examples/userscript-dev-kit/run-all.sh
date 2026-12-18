#!/bin/sh
# Runs the downloader tests. Usage: sh run-all.sh   (needs: npm i jsdom fake-indexeddb)
set -e
cd "$(dirname "$0")"
mkdir -p .work && cp sample/*.user.js .work/ && cp examples/*.js .work/ && cp harness/*.js .work/ 2>/dev/null || true
cd .work
for t in test test2 test3 test4 test5 test6 test7 test8; do echo "== $t"; timeout 170 node $t.js 2>&1 | tail -2; done
