import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it, vi } from "vitest"
import { eventQuery, eventQueryAsync } from "./storage-engine"
import type { EventRecord } from "./records"

const state = vi.hoisted(() => ({ root: "" }))
vi.mock("../core/app-root", () => ({ appRoot: () => state.root }))

it("timestamps mutations after transport delays using the live clock", async () => {
	const root = mkdtempSync(join(tmpdir(), "event-clock-"))
	state.root = root
	const started = join(root, "started"),
		release = join(root, "release")
	const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
	mkdirSync(join(root, ".bin"))
	mkdirSync(join(root, "scripts"))
	symlinkSync(resolve("scripts/go-store-worker.mjs"), join(root, "scripts/go-store-worker.mjs"))
	// Hold the real executable before it reads the already-submitted request.
	writeFileSync(
		join(root, ".bin/agenda"),
		`#!/bin/sh
: > ${quote(started)}
while [ ! -f ${quote(release)} ]; do sleep 0.01; done
exec ${quote(resolve(".bin/agenda"))}
`,
		{ mode: 0o700 },
	)
	const scope = { directory: join(root, "events"), handle: "clock-test" }
	const submittedAt = Date.now()
	const creation = eventQueryAsync<{ id: number }>({
		...scope,
		op: "create",
		input: { title: "Delayed create", at: "2026-11-01 09:00" },
	})
	try {
		await vi.waitFor(() => expect(existsSync(started)).toBe(true))
		const releasedAt = Date.now()
		expect(releasedAt).toBeGreaterThan(submittedAt)
		writeFileSync(release, "")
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
		writeFileSync(release, "")
		await creation.catch(() => undefined)
		eventQuery({ ...scope, op: "close" })
		rmSync(root, { recursive: true, force: true })
	}
})
