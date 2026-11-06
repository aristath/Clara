import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { domainTransport } from "../core/domain-client"
import { eventQuery, eventQueryAsync } from "./storage-engine"
import type { EventRecord } from "./records"

it("timestamps mutations after transport delays using the live clock", async () => {
	const root = mkdtempSync(join(tmpdir(), "event-clock-"))
	let started = false,
		release!: () => void
	const waiting = new Promise<void>((resolve) => {
		release = resolve
	})
	const original = domainTransport.async
	const delayed = vi.spyOn(domainTransport, "async").mockImplementation(async (request, signal) => {
		const native = request.request as { domain?: string; op?: string } | undefined
		if (!started && request.domain === "agenda" && native?.domain === "events" && native.op === "create") {
			started = true
			await waiting
		}
		return original(request, signal)
	})
	const scope = { directory: join(root, "events"), handle: "clock-test" }
	const submittedAt = Date.now()
	const creation = eventQueryAsync<{ id: number }>({
		...scope,
		op: "create",
		input: { title: "Delayed create", at: "2026-11-01 09:00" },
	})
	try {
		await vi.waitFor(() => expect(started).toBe(true))
		const releasedAt = Date.now()
		expect(releasedAt).toBeGreaterThan(submittedAt)
		release()
		const item = await creation
		const record = eventQuery<EventRecord>({ ...scope, op: "record", id: item.id })
		expect(record.createdAt).toBeGreaterThanOrEqual(releasedAt)
		expect(record.updatedAt).toBe(record.createdAt)
		const updatingAt = Date.now()
		await eventQueryAsync({ ...scope, op: "update", id: item.id, patch: { title: "Edited" } })
		const updated = eventQuery<EventRecord>({ ...scope, op: "record", id: item.id })
		expect(updated.createdAt).toBe(record.createdAt)
		expect(updated.updatedAt).toBeGreaterThanOrEqual(updatingAt)
		const deletingAt = Date.now()
		expect(eventQuery({ ...scope, op: "delete", id: item.id })).toBe(true)
		expect(eventQuery<number>({ ...scope, op: "deletedAt", id: item.id })).toBeGreaterThanOrEqual(deletingAt)
	} finally {
		release()
		await creation.catch(() => undefined)
		delayed.mockRestore()
		eventQuery({ ...scope, op: "close" })
		rmSync(root, { recursive: true, force: true })
	}
})
