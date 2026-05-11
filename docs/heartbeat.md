# Heartbeat

The heartbeat is the app's liveness signal: "I'm here."

It is intentionally small. It does not run the model, decide what Clara should
do, own working-memory behavior, or bound autonomous work.

## Runtime Signal

`src/lib/server/observability/activity.ts` emits `system.heartbeat` every few
seconds while the app process is alive. The event carries process metadata such
as pid, uptime, memory usage, and the configured activity heartbeat interval.

The browser activity stream and `hardware/unicorn_status_daemon.py` consume the
same `system.heartbeat` event. The LED daemon uses it only as freshness/liveness
evidence.

## Boundary

Heartbeat is not Clara's proactive loop. Clara's idle model-backed behavior
lives in [Autonomy](autonomy.md).
