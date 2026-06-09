#!/bin/sh
# Fetch up to 200 most recent pending reactions
node "$CLARA_APP_ROOT/scripts/soul-reactions.mjs" list
