import { randomUUID } from "node:crypto"
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { CLARA_DIR, PLAYBOOKS_DIR } from "$lib/server/core/paths"
import { domainObservations } from "$lib/server/core/domain-client"
import { dispatchToolJob, stopToolJobs } from "$lib/server/tools/jobs/service"
import { enableTestCoreEffects, restartTestCoreOwner } from "./test-core-owner"

it("mirrors copied sources learned only by a contextless native tool before acknowledging its result", async () => {
	const id = "generate-clara-video"
	const directory = join(PLAYBOOKS_DIR, id)
	const held = join(PLAYBOOKS_DIR, ".held-native-definition")
	mkdirSync(directory, { recursive: true })
	writeFileSync(join(directory, "playbook.js"), "// Controlled native-only copied definition\n")
	writeFileSync(
		join(directory, "playbook.json"),
		JSON.stringify({ name: "Native-only customized video", enabled: true }),
	)
	const dispatch = () =>
		dispatchToolJob({
			name: "list_playbooks",
			args: {},
			callId: randomUUID(),
			owner: { userId: "user-1", profile: "playbooks", runId: randomUUID(), workspace: process.cwd() },
			resources: [],
			dependencies: [],
		})
	let moved = false
	try {
		await enableTestCoreEffects(CLARA_DIR)
		const first = await dispatch()
		expect(first).toMatchObject({ ok: true })
		expect(first.text).toContain("Native-only customized video")
		expect(domainObservations().definitionSources).toMatchObject({
			roots: {
				[PLAYBOOKS_DIR]: { folders: { [id]: { path: directory } }, files: { [`${id}/playbook.json`]: true } },
			},
		})
		renameSync(directory, held)
		moved = true
		await restartTestCoreOwner()
		const after = await dispatch()
		expect(after).toMatchObject({ ok: true })
		const rows = after.data?.playbooks as { id: string; name: string }[]
		expect(rows.some((row) => row.id === id)).toBe(false)
		expect(rows.length).toBeGreaterThan(0)
		renameSync(held, directory)
		moved = false
		const repaired = await dispatch()
		expect(repaired.text).toContain("Native-only customized video")
	} finally {
		if (moved) renameSync(held, directory)
		await stopToolJobs()
		rmSync(directory, { recursive: true, force: true })
	}
})
