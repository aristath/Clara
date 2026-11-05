# Core host

The Go application owns public HTTP/WebSocket admission and the authentication
and profile lifecycle. It composes `packages/auth`, reuses shared storage, and
reads the existing `data/runtime.json`. `server.hostname` and `server.port` remain
the public address.

`AuthApplication.Handler` resolves application identity before dispatching native
handlers or forwarding declared legacy paths. `IdentityFrom` supplies that
context to composed domain handlers. Node consumes the resolved identity rather
than implementing a second cookie/service/profile policy.

The two existing processes communicate through private mode-0600 Unix sockets:
`~/.clara/core.sock` for Go owner queries and `~/.clara/legacy-core.sock` for Node
application requests and explicit effects. Owner intent is admitted only on an
actual Unix connection. Public proxy assertions are stripped. The supplied
`shared/service-auth.json` authenticates application service requests; its absence
does not break private IPC or otherwise valid browser sessions.

`NewLegacyHandler` remains composable for the native UI host. HTTP transport does
not replay uncertain actions or alter compression negotiation. Ordinary proxy
requests cannot invoke private effect callbacks. The shared IO adapter starts no
auth subprocess and never falls back to another writer.

Before public admission after a Go restart, Core restores the surviving Node
host's opaque auth observations. Changed guards are mirrored before public
acknowledgement. Private queries remain available during restoration to avoid a
startup dependency cycle. Node keeps chat/tool execution, resource leases and
unmigrated domain owners; identity initialization and push cleanup remain with
their current owners.

`Server` drains ordinary HTTP and cancels active upgraded tunnels on shutdown.
That closes transport connections, not the legacy process or its accepted jobs.
Full application operations coordinate both service units; a Go-only restart
keeps the legacy execution owner alive. Remove the temporary proxy and legacy
unit with their last real caller in M7.

Build with `npm run core:build`; check with `npm run core:check`.
