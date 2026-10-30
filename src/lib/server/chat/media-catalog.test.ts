import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { runWithUserContext } from "../core/users"
import { mediaCatalog } from "./media-catalog"
import { saveAssetBuffer, deleteAsset } from "./assets"
import { stopMediaCleanup } from "./media-deletion"

const fixture = vi.hoisted(() => ({ root: "" }))
vi.mock("../core/users", async (original) => {
	const actual = await original<typeof import("../core/users")>()
	return { ...actual, userDataDir: () => join(fixture.root, actual.currentUserId()) }
})
beforeEach(() => {
	fixture.root = mkdtempSync(join(tmpdir(), "media-sync-"))
})
afterEach(() => {
	stopMediaCleanup()
	for (const user of ["alice", "bob"]) runWithUserContext(user, () => mediaCatalog().close())
	rmSync(fixture.root, { recursive: true, force: true })
})

it("keeps media creation, updates and deletion private to each account", async () => {
	const alice = runWithUserContext("alice", () => mediaCatalog())
	await runWithUserContext("alice", () =>
		saveAssetBuffer(Buffer.from("text"), {
			id: "same-id",
			filename: "Visible.txt",
			mimeType: "text/plain",
			source: "tool",
		}),
	)
	await Promise.resolve()

	expect(runWithUserContext("bob", () => mediaCatalog().get("same-id"))).toBeNull()
	alice.update("same-id", { description: "New", tags: ["identity-seed"] })
	expect(alice.get("same-id")).toMatchObject({ description: "New", tags: ["identity-seed"] })
	await Promise.resolve()

	await runWithUserContext("alice", () => deleteAsset("same-id"))
	expect(alice.get("same-id")).toBeNull()
	await Promise.resolve()
})
