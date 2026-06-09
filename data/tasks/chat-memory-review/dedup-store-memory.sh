#!/bin/sh
# Dedup and store a single memory candidate.
# Expects CLARA_MEMORY env var to be set.

if [ -z "$CLARA_MEMORY" ]; then
  echo "Error: CLARA_MEMORY is required" >&2
  exit 1
fi

node -e "
const base = process.env.CLARA_BASE_URL || 'http://127.0.0.1:3000';
const memory = process.env.CLARA_MEMORY || '';
if (!memory || !String(memory).trim()) {
  throw new Error('memory input is required');
}
const response = await fetch(base + '/api/memory/dedup-store', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ memory }),
  signal: AbortSignal.timeout(25_000),
});
const text = await response.text();
if (!response.ok) {
  console.error(text);
  process.exit(1);
}
console.log(text);
"
