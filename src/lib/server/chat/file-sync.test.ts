import { expect, it } from "vitest"
import { testChatFiles } from "./file-test-support"
import { reconcileChatSync } from "./file-sync"

it("tracks file revisions, deletions and old IDs restored through an explicit edit", () => {
	const files = testChatFiles(),
		rows = new Map([[2, { id: 2, content: "initial" }]])
	expect(reconcileChatSync(files.directory, "messages", rows)).toMatchObject({
		highWater: 2,
		updates: [],
		deletes: [],
	})
	rows.set(2, { id: 2, content: "edited" })
	const edited = reconcileChatSync(files.directory, "messages", rows)
	expect(edited.updates).toEqual([{ seq: 1, id: 2 }])
	expect(reconcileChatSync(files.directory, "messages", rows).sequence).toBe(1)
	rows.delete(2)
	expect(reconcileChatSync(files.directory, "messages", rows).deletes).toEqual([{ seq: 2, id: 2 }])
	rows.set(2, { id: 2, content: "restored" })
	expect(reconcileChatSync(files.directory, "messages", rows).updates.at(-1)).toEqual({ seq: 3, id: 2 })
})
