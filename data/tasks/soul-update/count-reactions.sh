#!/bin/sh
# Count unprocessed reactions (threshold: 100)
node "$CLARA_APP_ROOT/scripts/soul-reactions.mjs" count --threshold 100
