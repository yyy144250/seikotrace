#!/bin/sh
# The caller owns this fresh private staging directory and removes it on exit.
set -eu
work=${1:?expected an absolute staging directory}
case "$work" in /*) ;; *) exit 2;; esac
mkdir "$work/app" "$work/home"
npm pack --silent --pack-destination "$work"
for entry in package.json package-lock.json tsconfig.json src test; do
  cp -R "examples/langchain-service/$entry" "$work/app/"
done
cd "$work/app"
npm ci --ignore-scripts --no-audit --no-fund --prefer-offline
npm install --ignore-scripts --no-save --no-audit --no-fund --prefer-offline "$work"/seikotrace-*.tgz
test -d node_modules/seikotrace
test ! -L node_modules/seikotrace
