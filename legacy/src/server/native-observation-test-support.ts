import { fixtureEffect } from "./test-core-owner"

// Fault injection observes the real retained owner; it stores no application state.
export function nativeObservation(args?: Record<string, unknown>, user = "user-1") {
	return fixtureEffect<Record<string, unknown>>("domainObservations", args, user)
}
