# Native phone display and mobile access

M5.7 completed on 2026-11-12. Runtime `d1b45643f6a7d0f7bb21bd0b76c72a318839423f`
is integrated, pushed, built, deployed and verified on `clara.local`.
TS reference: `f43c2b97a1cefe4b43eb7f9a69efd5fb97df2c5e`.

## Ownership and contracts

1. Core's display HTTP handlers and existing tools share input preparation,
   primary-profile public-chat checks, the current conversation-link record and
   media visibility. Gallery authentication uses the dedicated phone token before
   inspecting media. Only the five latest safe generated primary/shared images
   are selected; each file request checks current membership.
2. The existing retained Go execution process sends authenticated phone requests,
   streams saved media and retains the original physical result. Attention speech
   reuses native preparation and direct CPU PCM transport. Quiet skips synthesis;
   errors after an accepted cue explain that attention was already shown. The
   fixed local conversation URL launches through the existing process owner.
3. Core owns the existing tunnel's loopback listener and its lifecycle. It composes
   the same auth owner used for pairing, device proof, handoffs and browser cookies.
   Host/origin gates, bootstrap bounds/rate limits, stripped internal credentials,
   expected-user context, streaming and active-connection revocation/expiry stay
   at that boundary. Listener failures retry; shutdown releases owned sockets.
4. Positive mobile configuration sources travel in the existing auth observations.
   Phone shared-directory/link guards and accepted continuations use existing
   native domain observations and receipts. No new records, journals or mutation
   authorities are introduced. Restoring original unavailable storage permits
   recovery without bootstrapping credentials or disabling known configuration.
5. Both proxy hops preserve bytes buffered after WebSocket upgrade headers.
   The tunnel provider, independent phone service, Android platform, inference,
   terminal PTY host and desktop protocol keep their existing independent roles.
   Terminal/desktop application migration belongs to M5.8.

The replaced TS display clients, gallery/generated-media wrapper, display routes,
mobile listener/proxy/access/device facades and unused audio/TTS adapters are
removed. Auth fixture adapters remain test-only. Current tool/media tests use a
controlled local phone endpoint instead of the deleted Node transport mock.

## Reviews and validation

The final predecessor-functionality, isolation, holistic and simplification
reviews found no further issues on tree
`c9de5e0429e0b36d4db060cd0ff075676aad8b6c`. Fast-forward integration and normal
commit formatting left that tree unchanged.

Focused workstation checks cover dedicated authentication, private-profile media
exclusion, current gallery membership, range reads, current-link/public-chat
admission, storage substitution/outage, Quiet, direct speech PCM and partial speech
failure. Physical checks retain accepted cues/media receipts and mark lost replies
uncertain without resending. Mobile checks cover native pairing, credential
stripping, bootstrap bounds/rate limits, HTTP streaming and upgraded handshake
bytes, revocation, expiry, shutdown and listener bind recovery.

The actual process-loss fixture kills and replaces Core with Node absent. The
surviving native executor returns the original accepted phone cue, including after
another lost final reply, without sending it twice. Existing speech/sound recovery
checks remain part of that same retained-lifetime fixture.

The full application run covered 2,589 checks. Its five failing assertions and
one fixture teardown were corrected and passed their affected reruns: actual
native display transport replaced the deleted Node mock, runtime expectations
follow native mobile startup, context assertions follow the current template,
and cold native startup now completes during disposable fixture setup. Tool
deadlines and behavior assertions were preserved. The final guarded-media run
passed all 29 affected application checks.

The full browser run passed 165 checks with one existing fixture-hold skip. Its
single chat-restart timing failure passed an isolated rerun against the current
native build without changing its assertion or deadline. Native race checks
covered Core and its domains; two failures were corrected and their affected
checks passed. One exposed duplicate cancellation of the same queued/canonical
playbook reference; cancellation now deduplicates that original work identity.
The other fixture now exercises an actual remaining Node leaf. The final native
phone/mobile race checks pass. Vet, types, lint, shared types, documentation and
the shared-filesystem gate passed. Every other native module also passed its
race tests and vet. Normal commit hooks passed formatting, lint, documentation,
types, shared types and the production build without repeating behavioral suites.

## Release and cleanup

The committed runtime was built and activated after accepted work settled.
The handoff preserved original filesystem, authentication, calendar and sound
observations, terminal registrations and settled playbook receipts before Core
startup. Canonical user data, service overrides and independent services were
preserved.

One brief read-only check verified loaded artifacts, authenticated health, chat
admission, native phone status and gallery, mobile ownership/authentication, and
served assets. It sent no phone cue, speech, media change or browser launch.
Runtime probing stopped after successful verification.

The completion documentation is a separate documentation-only commit; it does
not require another application build or restart. M5.8 terminal/desktop hosting
is the next unfinished item; refresh ownership before claiming it.
