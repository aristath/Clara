# M3.8 coordinated chat cutover

This records the preparation boundary for M3.8. The milestone remains unfinished:
the qualified M3.7 dependency, public chat POST transfer, final cleanup/lifecycle
wiring, integrated reviews and drained production cutover are still required.
This preparation is not a deployed M3.8 release.

TS predecessor: `ffe7319c4b5a7b5353024839d3f18a2b5b7be36a`.
Preparation incorporates the separately qualified image revision `c7d15f09`.

## Existing owners reused

- `conversations.Owner` retains canonical chats, jobs, queues, results and guards.
- `LiveRuns` supplies exact user/run state, cancellation, events and subscriptions.
- `JobHost` owns admission, coroutines, resource leases and job settlement.
- The response package performs raw isolated-model HTTP exchange.
- Existing invocation/publication receipts carry started work and returned results
  through local publication repair and Go replacement. No second journal or store.

Generic agent effects now dispatch their existing canonical workflow child
directly. A native isolated-model helper and native unit checks are prepared,
but its production switch waits for M3.7's shared busy owner. The current isolated
model transport and its busy-state tests remain active in this preparation.
The helper retains raw completions before presentation. Interrupted unfinished
inference remains unknown, with its input and accepted tool results preserved;
recovery never starts another inference.
Selected JavaScript playbook agents and physical M4/M5 effects remain with their
documented owners.

Conversation edit guards, follow-up and rest tools now use native run facts.
Clear captures the original target, edits history once, retains native abort state
and saves canonical cancellation intents before returning. It does not wait for an
uninterruptible provider. Existing job cancellation/recovery settles the original
work while preserving returned output and held resources. Replaying clear cannot
select a newer run or its independent jobs. Node retains subscription/voice and
directory/provider-identity data callbacks, plus deletion cleanup until integration.
Run aborts share that cancellation helper and retry when accepted jobs exist but
their execution owner is unavailable. Cancelling a stored partial result preserves
its accepted text, data and attachments with the existing cancellation marker.

`CheckNewThought` supplies both HTTP preparation and the canonical admission
check under the existing conversation writer. An unaccepted run rechecks the
latest final assistant anchor, normal/unarchived metadata and privacy before
allocation. Replaying an accepted run reuses its assistant row despite newer
edits. Public admission errors retain their status and are distinct from queue busy.

The opaque Node retainer preserves completed native receipts over late incomplete
registration observations. This closes a recovery race that could replace the
raw caller's retained error with a structured canonical job result. Terminal
workflow projection and explicit acknowledgement remain supported.

## Preparation evidence

`packages/core/domains/testdata/chat-http-predecessor.json` captures 21 actual TS
route admission/options cases. Native replay includes unavailable storage repair
and profile isolation. The public POST route is not yet transferred.

Native race checks cover atomic anchor/privacy admission, accepted registration
replay after newer edits, original cancellation scope, unavailable observations,
canonical child/coordinator execution and isolated model receipt repair.
Existing follow-up/rest predecessor fixtures retain exact outputs and stored bytes.

Unchanged assembled checks cover Go jobs through JavaScript playbooks to Go
children, restart, cancellation/resource retention, coordinator slots, selected
playbook agents, raw workflow publication and native speech batches.

Compilation and these targeted checks do not establish final M3.8
qualification. The full milestone requires all four review perspectives clean on
one unchanged integrated candidate, normal gates/hooks, exact-revision deployment,
brief live proof and scoped cleanup.
