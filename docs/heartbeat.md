# Heartbeat

The heartbeat is the app's liveness signal: "I'm here."

It is intentionally small. It does not run the model, decide what Clara should
do, own event context behavior, or bound autonomous work.

## Runtime Signal

[The native heartbeat owner](../packages/core/domains/heartbeat.go) emits `system.heartbeat` on the
configured activity heartbeat interval while the app process is alive. The
default interval is `1500ms`; it can be edited from Settings -> Device Runtime.
The event carries process metadata such as pid, uptime, memory usage, and the
configured activity heartbeat interval.

The browser activity stream consumes the same `system.heartbeat` event as
freshness/liveness evidence.

## Boundary

Heartbeat is not Clara's proactive loop. Clara's idle model-backed behavior
lives in [Autonomy](autonomy.md). This liveness signal does not supply model
instructions or invoke the model.
