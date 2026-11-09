import { rmSync } from "node:fs"
import { afterAll, beforeAll, expect, it } from "vitest"
import { runWithUserContext } from "../core/users"
import { mediaCatalog } from "./media-catalog"
import { saveAssetBuffer, deleteAsset } from "./assets"
import { stopMediaCleanup } from "./media-deletion"

import { CLARA_DIR } from "../core/paths"
import { enableTestCoreEffects } from "../../../server/test-core-owner"
import { userDataDir } from "../core/users"
beforeAll(() => enableTestCoreEffects(CLARA_DIR))
afterAll(async () => {
	await stopMediaCleanup()
	for (const user of ["alice", "user-2"]) runWithUserContext(user, () => mediaCatalog().close())
	for (const user of ["alice", "user-2"]) rmSync(userDataDir(user), { recursive: true, force: true })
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

	expect(runWithUserContext("user-2", () => mediaCatalog().get("same-id"))).toBeNull()
	alice.update("same-id", { description: "New", tags: ["identity-seed"] })
	expect(alice.get("same-id")).toMatchObject({ description: "New", tags: ["identity-seed"] })
	await Promise.resolve()

	await runWithUserContext("alice", () => deleteAsset("same-id"))
	expect(alice.get("same-id")).toBeNull()
	await Promise.resolve()
})
