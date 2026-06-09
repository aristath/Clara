#!/bin/sh
# Mark reactions as processed.
# Expects REACTIONS_JSON env var containing the reactions data.
if [ -z "$REACTIONS_JSON" ]; then
  echo "Error: REACTIONS_JSON is required" >&2
  exit 1
fi
# Pipe the exact JSON to stdin. A quoted heredoc would pass the literal
# "$REACTIONS_JSON"; an unquoted one would mangle JSON backslashes — printf is safe.
printf '%s' "$REACTIONS_JSON" | node "$CLARA_APP_ROOT/scripts/soul-reactions.mjs" mark
