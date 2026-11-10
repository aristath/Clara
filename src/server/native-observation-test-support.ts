import { executionEffectAsync } from "$lib/server/core/execution-client"

// Only the disposable Go fixture uses this boundary for fault injection. The
// production retainer remains native and has no Node observation callback.
export function nativeObservation(args?: Record<string, unknown>) {
	return executionEffectAsync<Record<string, unknown>>("domainObservations", args)
}
