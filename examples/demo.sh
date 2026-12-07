#!/usr/bin/env bash
# The whole lifecycle on a disposable repository, with a scripted agent in place of Claude Code, so it costs nothing and
# gives the same result every time:
#   round 0: the agent's change is incomplete -> hidden acceptance fails -> automatic repair
#   round 1: the repaired change passes every gate -> report (local-only: nothing is pushed anywhere)
#
#   bash examples/demo.sh            scripted agent
#   bash examples/demo.sh --real     the real Claude Code CLI (uses your own model access)
#   Any further arguments go to `factory run`, for example: bash examples/demo.sh --verify-mode docker
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/tfl-demo-XXXXXX")"
trap 'rm -rf "$WORK" "$ROOT/repositories.demo.yaml"' EXIT

# 1. A disposable "remote": a bare repository with a main and a develop branch.
cp -R examples/sample-app "$WORK/src"
git -C "$WORK/src" init -q -b main
git -C "$WORK/src" -c user.name=demo -c user.email=demo@example.invalid add -A
git -C "$WORK/src" -c user.name=demo -c user.email=demo@example.invalid commit -q -m "sample shop"
git -C "$WORK/src" branch develop
git clone -q --bare "$WORK/src" "$WORK/remote.git"

# 2. A registry that authorizes exactly that repository.
cat > repositories.demo.yaml <<YAML
organization: demo
agent: { mode: host, model: sonnet, maxTurns: 40, skills: [tdd] }
repositories:
  sample-app:
    repository: demo/sample-app
    url: $WORK/remote.git
    profile: sample-app
YAML

# 3. The agent: scripted unless --real.
REAL=0
if [ "${1:-}" = "--real" ]; then REAL=1; shift; fi
if [ "$REAL" = 0 ]; then
  cp -R examples/scenario "$WORK/scenario"
  printf '#!/bin/sh\nexec node "%s/examples/fake-claude.mjs" --scenario "%s/scenario" "$@"\n' "$ROOT" "$WORK" > "$WORK/claude"
  chmod +x "$WORK/claude"
  export FACTORY_CLAUDE_BIN="$WORK/claude"
fi

# 4. One task, one run.
set +e
npm run --silent factory -- run \
  --config repositories.demo.yaml \
  --repo sample-app \
  --spec examples/task.md \
  --acceptance examples/acceptance \
  --artifacts artifacts/demo \
  --local-only "$@"
CODE=$?
set -e
echo
echo "exit code: $CODE"
echo "branches on the disposable remote (unchanged by a local-only run):"
git -C "$WORK/remote.git" branch --list
echo "report: $ROOT/artifacts/demo/report.md"
exit $CODE
