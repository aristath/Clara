import { expect, it } from "vitest"
import type { SystemMetrics } from "../../../../apps/clara-ui/src/browser/index.js"
import { restartTestCoreOwner, enableTestCoreEffects } from "../../../server/test-core-owner"
import { domainTransport, type DomainReply } from "../core/domain-client"
import { CLARA_DIR } from "../core/paths"
import { GoTransportError } from "../core/go-engine"

it("keeps native metrics usable after the actual shared Core owner restarts", async () => {
	const readMetrics = async () => {
		const reply = await domainTransport.async<DomainReply<SystemMetrics>>({
			domain: "_test-http",
			method: "GET",
			path: "/api/system/metrics",
			user: "user-1",
		})
		expect(reply.status).toBe(200)
		expect(reply.headers?.["Cache-Control"]).toBe("no-store")
		return reply.result
	}
	await enableTestCoreEffects(CLARA_DIR)
	const first = await readMetrics()
	expect(Array.isArray(first.gpus)).toBe(true)
	const reading = readMetrics()
	const settled = reading.then(
		() => undefined,
		(error: unknown) => {
			expect(error).toBeInstanceOf(GoTransportError)
		},
	)
	const { before, after } = await restartTestCoreOwner()
	await settled
	expect(after).not.toBe(before)
	const metrics = await readMetrics()
	expect(metrics.sampledAt).toBeGreaterThan(0)
	expect(Array.isArray(metrics.gpus)).toBe(true)
	expect(typeof metrics.subconsciousActive).toBe("boolean")
	await enableTestCoreEffects(CLARA_DIR)
	const reply = await domainTransport.async<DomainReply<SystemMetrics>>({
		domain: "_test-http",
		method: "GET",
		path: "/api/system/metrics",
		user: "user-1",
	})
	expect(reply.status).toBe(200)
	expect(reply.headers?.["Cache-Control"]).toBe("no-store")
	expect(typeof reply.result.subconsciousActive).toBe("boolean")
	expect(Array.isArray(reply.result.gpus)).toBe(true)
	expect(reply.result.gpuPower === null || typeof reply.result.gpuPower?.powerLimitWatts === "number").toBe(true)
}, 20000)
