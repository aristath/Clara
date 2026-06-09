#!/bin/sh
# Mark a chat window as reviewed.
# Expects WINDOW_JSON env var containing the window object.

if [ -z "$WINDOW_JSON" ]; then
  echo "Error: WINDOW_JSON is required" >&2
  exit 1
fi

node -e "
const { execSync } = require('child_process');
const window = JSON.parse(process.env.WINDOW_JSON || '{}');
const script = process.env.CLARA_APP_ROOT + '/scripts/chat-memory-review.mjs';
const payload = JSON.stringify({
  user_id: window.user_id,
  session_id: window.session_id,
  through_message_id: window.through_message_id,
});
execSync('node ' + script + ' mark', { input: payload, stdio: ['pipe', 1, 2] });
"
