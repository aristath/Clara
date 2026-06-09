#!/bin/sh
# List chat memory review candidates.
node "$CLARA_APP_ROOT/scripts/chat-memory-review.mjs" list --limit 4 --window-messages 16 --older-than-minutes 45
