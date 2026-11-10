import { beforeAll, expect, it } from "vitest"
import { mkdirSync, readFileSync, renameSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR, USERS_DIR } from "../core/paths"
import { mediaQuery } from "../chat/media-engine"
import { nativeRuntime, publishRuntimeOperations } from "../../../server/native-playbook-test-support"
import { runWithUserContext } from "../core/users"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { enableTestCoreEffects, restartTestCoreOwner } from "../../../server/test-core-owner"

beforeAll(() => enableTestCoreEffects(CLARA_DIR))

it("prunes through the sole writer, protects pending tool owners across profiles, and recovers source guards after Core loss", async () => {
	const cleanupPlaybookHistory = (now: number) => mediaQuery.async<number>({ op: "history-prune", now })
	const now = Date.now()
	const old = now - 2 * 24 * 60 * 60 * 1000
	await publishRuntimeOperations(
		["user-1-parent", "clara-parent", "expired"].flatMap((id) => [
			{
				method: "createPlaybookRun",
				args: [{ id, playbookId: "test", mode: "manual", runAsUserId: "user-1", inputs: {} }, old],
			},
			{ method: "updatePlaybookRun", args: [id, { status: "succeeded", completedAt: old }, old] },
		]),
	)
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
	expect(nativeRuntime.getPlaybookRun("expired")).toBeNull()
	for (const user of ["user-1", "clara"]) expect(nativeRuntime.getPlaybookRun(user + "-parent")).not.toBeNull()
	const retained = readFileSync(join(CLARA_DIR, "playbook-runtime/state.json"))
	const actions = join(USERS_DIR, "clara/actions")
	renameSync(actions, actions + ".held")
	try {
		await restartTestCoreOwner()
		await expect(cleanupPlaybookHistory(now)).rejects.toThrow()
		expect(readFileSync(join(CLARA_DIR, "playbook-runtime/state.json"))).toEqual(retained)
		for (const user of ["user-1", "clara"]) expect(nativeRuntime.getPlaybookRun(user + "-parent")).not.toBeNull()
	} finally {
		renameSync(actions + ".held", actions)
	}
	expect(await cleanupPlaybookHistory(now)).toBe(0)
})
