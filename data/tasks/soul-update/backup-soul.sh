#!/bin/sh
# Backup SOUL.md with timestamp, then prune to the 10 most recent backups.
cp ~/.clara/identity/SOUL.md ~/.clara/identity/SOUL.md.$(date +%Y%m%d-%H%M%S).bak
ls -1t ~/.clara/identity/SOUL.md.*.bak 2>/dev/null | tail -n +11 | while read -r old; do
  rm -f "$old"
done
