#!/bin/sh
# Verify SOUL.md was updated recently
test $(( $(date +%s) - $(stat -c %Y ~/.clara/identity/SOUL.md) )) -lt 120 && echo 'verified' || (echo 'SOUL.md mtime unchanged — write was not called' && exit 1)
