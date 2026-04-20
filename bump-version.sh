#!/usr/bin/env bash
set -euo pipefail

if command -v node >/dev/null 2>&1; then
	NODE_BIN="$(command -v node)"
elif command -v node.exe >/dev/null 2>&1; then
	NODE_BIN="$(command -v node.exe)"
elif [ -x "/c/Program Files/nodejs/node.exe" ]; then
	NODE_BIN="/c/Program Files/nodejs/node.exe"
elif [ -x "/c/Program Files/Volta/node.exe" ]; then
	NODE_BIN="/c/Program Files/Volta/node.exe"
else
	echo "Node.js not found in Git Bash PATH." >&2
	exit 1
fi

"$NODE_BIN" scripts/bump-version.js "$@"
