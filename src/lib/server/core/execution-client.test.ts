import { expect, it } from "vitest"
import { executionEffect } from "./execution-client"
import { domainObservations, executionHostIdentity, registerExecutionHost } from "./domain-client"

it("uses the real native lifetime and preserves opaque values across the JSON transport", () => {
	registerExecutionHost()
	const original = executionEffect<{ host: string }>("jobProvider", { command: "list" }).host
	expect(executionHostIdentity).toBe(original)
	expect(original).toMatch(/^[0-9a-f-]{36}$/)
	const callId = "opaque-native-client"
	const returned = domainObservations({
		pending: { callId, raw: { literal: [true, null, "α🐾"], negativeZero: -0, infinity: Infinity, nan: NaN } },
	})
	const raw = returned.active.find((frame) => frame.callId === callId)!.raw as Record<string, unknown>
	expect(raw.literal).toEqual([true, null, "α🐾"])
	expect(Object.is(raw.negativeZero, -0)).toBe(true)
	expect(raw.infinity).toBe(Infinity)
	expect(Number.isNaN(raw.nan)).toBe(true)
	raw.literal = "observer mutation"
	expect(domainObservations({ lookupCall: callId }).active[0].raw).toMatchObject({ literal: [true, null, "α🐾"] })
	domainObservations({ settled: callId })
	expect(domainObservations({ lookupCall: callId }).active).toEqual([])
	registerExecutionHost()
	expect(executionHostIdentity).toBe(original)
})
