# Browser policy and shared-code retirement

M6.4 is complete. Runtime release
`4bf156d52531ac0617737fa4b8e0eec38f29d567` is merged, pushed, deployed and verified.
TS predecessor: `195596f93056616a4a953775ac94ea204af0da18`.

## Ownership and consumers

| Concern                                                            | Native owner and browser responsibility                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Device defaults, permissions, autonomy, compaction and tool intent | `packages/settings` owns normalization and evaluation. Forms use its existing JSON defaults/fields and submit editable values to the same owner before saving.                                                                                                                                  |
| Tool exposure                                                      | Go's tool catalogue projects default exposure; the form displays that value and explicit draft overrides. It does not select model tools or authorize execution.                                                                                                                                |
| Model capabilities                                                 | `packages/llm-response` owns model rules. Remaining operator/test callers use the existing native response client.                                                                                                                                                                              |
| SOUL                                                               | `packages/identity` validates and publishes modules. The browser composes text for display and retains editable drafts; no browser validator controls paths or publication.                                                                                                                     |
| Sound sequences                                                    | `packages/sounds` validates the graph. Browser tokenization supports the editor; read-only native validation supplies graph feedback without choosing takes or playing audio. Lost save replies are confirmed against the guarded canonical catalog by the same native publisher normalization. |
| Browser communication and interaction                              | `apps/clara-ui/src/browser` owns ordinary JavaScript HTTP/live transport, content display and browser state. Existing UI feature modules retain focus, editing, playback, reconnect and account guards.                                                                                         |
| Current TypeScript tooling                                         | Test/operator callers import browser helpers and passive declaration files; application TS/TSX and the former shared npm package are retired. M7 tracks remaining native-client/test tooling.                                                                                                   |

All former shared exports were traced through UI entries, HTML scripts, browser
workers, current tests and operational/native clients. This handoff preserves one
store writer and one queue/resource owner. It adds no execution host or store. JSON boundary checks still reject values that JavaScript serialization would erase; environment serialization remains native.

## Reviews, checks and release

The predecessor, isolation, holistic and simplification reviews covered the
native owners, every former shared consumer, inline HTML controllers, browser
workers, independent Node operator imports and asset entries. Fixes included
preserving invalid editable values until the save validator reports them,
retaining the special heartbeat field, aborting stale sound feedback, keeping
preview available after advisory-validation outages, and confirming lost sound
save replies against durable canonical publication rather than synthesized
defaults. No store or execution authority was added.

Local validation passed across the full current unit/browser runs and affected
reruns after corrections: native Settings/Playbooks, composer/stream reconnect,
editor, desktop, uploads, notifications and the retained browser interactions.
Affected native race checks and package vet passed for settings, sounds, model
responses and Core routes. Type, lint, filesystem, documentation and browser
asset checks passed. No check used live inference or sent real notifications.
Normal format, lint, Go format,
documentation, type and production-build commit gates passed without changing
the reviewed tree `c5fcff20a8de2972be1db135fbcda7aed4c7fee5`. All four reviews
were clear on that same unchanged integrated candidate.

The committed runtime was built and activated after accepted work settled.
Original storage/authentication guards, accepted receipts and unresolved outcomes
were preserved without replaying actions. The handoff retained configuration,
customized workflows, service overrides and independent services.

One brief read-only proof verified loaded artifacts, health, native settings
normalization, tool exposure, sound feedback, restored admission and served browser
assets. It started no inference, notification, playback or publication work.
Runtime probing stopped after it passed. M6.5 and M7 remain separately tracked.
