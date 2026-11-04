# Chat context preparation

Go owns token estimates, capacity and response budgets, source/tool grouping,
rolling selection, recollection decisions and projection, archived reasoning,
compaction segments, operational facts, source/recipe hashes, summary acceptance,
retry metadata, stored-message planning and wire projection, and selection of
prepared context views.

The package is stateless. It receives snapshots and returns projections; it does
not read chats, call models, search memory, or persist derived records. Existing
conversation APIs retain the single file per chat and its compaction records.

TypeScript keeps application scheduling, model/search/media I/O, authorized
media resolution, template rendering, and object-identity metadata. Go returns
explicit slots for its generated media parts; attachment bytes stay in Core and
never cross the calculation pipe. Planning performs no media I/O, and final
materialization resolves only retained messages. Each projection includes source
observations and reasoning in the same calculation. Its ICU
`Intl.Segmenter` supplies the existing language-specific word boundaries; Go owns
the eligibility threshold. Reasoning parsing is shared with the Go conversation
owner. Ordered JSON, UTF-16 strings, special numbers, and source hashes use the
shared storage value helpers.

The supervised `chat-context` executable uses the existing pipe transport.
Calculations can be retried after worker loss without repeating model or tool
calls. A failed replacement remains a recoverable error instead of blocking Core
in an endless synchronous reconnect loop. Rolling replies return original indices and changed projections rather
than copying the retained archive back over the pipe.

`go test -race ./...` checks captured TypeScript predecessor outputs, request
framing, and damaged-request isolation. Adapter tests cover actual worker
replacement, metadata identity, inference outcomes, and complete chat flows.
The fixture baseline is repository revision `2ac9a99a`.

`testdata/message-projection-predecessor.json` captures 792 TypeScript cases
at `2c19d237`, including exact serialized planning/materialized messages and
reference metadata. Consumer tests compare these outputs, exercise actual native
worker replacement and lost replies, and prove media bytes stay outside requests.
