# Identity and soul updates

Clara's current SOUL and per-user USER text are versioned records in
`~/.clara/app.sqlite`. They are not live `SOUL.md`/`USER.md` files in each profile.
[core/identity.ts](../src/lib/server/core/identity.ts) reads the latest content:
SOUL uses key `clara`, USER uses the active profile ID.

## Editing and restoration

`GET /api/identity` returns `{soul, user}`; PUT validates and saves both as new
versions. `/api/identity/versions` lists history. POST `/api/identity/restore`
accepts target `soul` or `user` and a version, then appends its content as a new
latest version instead of deleting history.

The contextual `propose_identity_edit` tool requires an agent runner, obtains a
MAGI verdict, and saves only `CONSENSUS: approve`. See [agents](agents.md).
Chat rebuilds identity context on each run. Generic autonomy loads SOUL and
HEARTBEAT without a user's USER; user autonomy includes the matching USER.

## Daily reaction-driven update

[soul/update.ts](../src/lib/server/soul/update.ts) runs in-process at 03:00 local
process time. It is enabled unless `soulUpdate.enabled` is explicitly false.
It is no longer a Markdown task or independent systemd timer.

At least 100 unprocessed reactions are required; up to 200 are fetched with
context. The pipeline summarizes patterns, judges whether change is warranted,
asks MAGI to approve the brief, and reviews at most five candidate drafts.
A successful final review needs `TALLY: 3/3`. Saving creates an identity version
and verifies read-back. Processed terminal outcomes mark reactions processed;
below-threshold work does not. Infrastructure failures do not represent an approved update.

Prompts live under [data/soul](../data/soul); the job uses current device LLM
settings. It has a one-hour total deadline and writes detailed [run logs](run-logging.md).
[scripts/run-soul-update.mjs](../scripts/run-soul-update.mjs) is a manual operational
entry; it can change real identity/reaction state and is not a read-only diagnostic.
