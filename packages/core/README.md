# Core host

The Go application owns the public listener and connection lifecycle. It reads
`data/runtime.json` and the supplied `~/.clara/shared/service-auth.json` through
shared storage, without initializing domain stores or execution workers.

`NewLegacyHandler` exposes the current Node HTTP/stream/WebSocket contract as a
composable handler for the native UI host. M1 keeps Node as the single execution owner on loopback
`server.legacyPort`; `server.hostname` and `server.port` remain public. Authenticated
proxy locality is independent of application service/profile authentication.
The transport does not replay uncertain requests or alter compression negotiation.

`Server` drains ordinary HTTP and cancels active upgraded tunnels on shutdown.
That closes transport connections, not the legacy process or its accepted jobs.
Full application operations coordinate both service units; a Go-only restart
keeps the legacy execution owner alive. Remove the temporary proxy and legacy
unit with their last real caller in M7.

Build with `npm run core:build`; check with `npm run core:check`.
