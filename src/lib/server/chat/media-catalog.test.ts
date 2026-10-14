import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { runWithUserContext } from "../core/users"
import { mediaCatalog } from "./media-catalog"
import { resetSyncAvailableForTests, subscribeSyncAvailable, type SyncAvailableSignal } from "../sync/change-signal"

const fixture = vi.hoisted(() => ({ root: "" }))
vi.mock("../core/users", async (original) => {
	const actual = await original<typeof import("../core/users")>()
	return { ...actual, userDataDir: () => join(fixture.root, actual.currentUserId()) }
})
beforeEach(() => {
	fixture.root = mkdtempSync(join(tmpdir(), "media-sync-"))
	resetSyncAvailableForTests()
})
afterEach(() => {
	for (const user of ["alice", "bob"]) runWithUserContext(user, () => mediaCatalog().close())
	rmSync(fixture.root, { recursive: true, force: true })
	resetSyncAvailableForTests()
})

it("signals owned create, update and deletion without SQLite triggers or cross-user visibility", async () => {
	const signals: SyncAvailableSignal[] = []
	const unsubscribe = subscribeSyncAvailable((signal) => signals.push(signal))
	const alice = runWithUserContext("alice", () => mediaCatalog())
	alice.create({
		id: "same-id",
		storageKey: "same-id.txt",
		filename: "Visible.txt",
		mimeType: "text/plain",
		sizeBytes: 0,
		sha256: "hash",
		width: null,
		height: null,
		source: "tool",
		createdAt: 1,
		description: "",
		tags: [],
		people: [],
		provenance: null,
	})
	await Promise.resolve()
	expect(signals).toMatchObject([{ userId: "alice", entities: ["assets"] }])
	expect(runWithUserContext("bob", () => mediaCatalog().get("same-id"))).toBeNull()
	alice.update("same-id", { description: "New", tags: ["identity-seed"] })
	await Promise.resolve()
	expect(signals).toHaveLength(2)
	alice.delete("same-id")
	await Promise.resolve()
	expect(signals).toHaveLength(3)
	expect(signals.every((signal) => signal.userId === "alice")).toBe(true)
	unsubscribe()
})
