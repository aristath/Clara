import { afterAll, beforeAll, expect, it } from "vitest"
import { mkdirSync, readFileSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR, USERS_DIR } from "../core/paths"
import { createAppStore } from "../core/app-store"
import { runWithUserContext } from "../core/users"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { cleanupPlaybookHistory } from "./cleanup"
import { enableTestCoreEffects, restartTestCoreOwner } from "../../../server/test-core-owner"

beforeAll(() => enableTestCoreEffects(CLARA_DIR))
afterAll(() => rmSync(CLARA_DIR, { recursive: true, force: true }))

it("prunes through the sole writer, protects pending tool owners across profiles, and recovers source guards after Core loss", async () => {
	const app = createAppStore(CLARA_DIR)
	const now = Date.now()
	const old = now - 2 * 24 * 60 * 60 * 1000
	for (const id of ["user-1-parent", "clara-parent", "expired"]) {
		app.createPlaybookRun({ id, playbookId: "test", mode: "manual", runAsUserId: "user-1", inputs: {} }, old)
		app.updatePlaybookRun(id, { status: "succeeded", completedAt: old }, old)
	}
	for (const user of ["user-1", "clara"]) {
		mkdirSync(join(USERS_DIR, user), { recursive: true })
		runWithUserContext(user, () =>
			getToolJobStore().create({
				name: "image_render",
				callId: "pending",
				args: {},
				resources: [],
				dependencies: [],
				owner: { userId: user, runId: user + "-parent", workspace: CLARA_DIR },
			}),
		)
	}
	expect(await cleanupPlaybookHistory(now)).toBe(1)
	expect(app.getPlaybookRun("expired")).toBeNull()
	for (const user of ["user-1", "clara"]) expect(app.getPlaybookRun(user + "-parent")).not.toBeNull()
	const retained = readFileSync(join(CLARA_DIR, "playbook-runtime/state.json"))
	const actions = join(USERS_DIR, "clara/actions")
	renameSync(actions, actions + ".held")
	try {
		await restartTestCoreOwner()
		await expect(cleanupPlaybookHistory(now)).rejects.toThrow()
		expect(readFileSync(join(CLARA_DIR, "playbook-runtime/state.json"))).toEqual(retained)
		for (const user of ["user-1", "clara"]) expect(app.getPlaybookRun(user + "-parent")).not.toBeNull()
	} finally {
		renameSync(actions + ".held", actions)
	}
	expect(await cleanupPlaybookHistory(now)).toBe(0)
	app.close()
})
