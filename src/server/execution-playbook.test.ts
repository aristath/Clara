import { startTestPhoneDisplay } from "./native-display-test-support"
import { controlledVideoBackend } from "./native-video-test-support"
import { existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { beforeAll, afterAll, afterEach, beforeEach, expect, it, vi } from "vitest"
import { CLARA_DIR, PLAYBOOKS_DIR } from "$lib/server/core/paths"
import { nativeRuntime, publishRuntimeOperations } from "./native-playbook-test-support"
import { settingsMutation } from "$lib/server/core/settings-engine"
import { loadDeviceSettings } from "$lib/server/core/settings"
import { enqueueToolJob, waitForToolJob, stopToolJobs, cancelToolJob } from "$lib/server/tools/jobs/service"
import { chatStore } from "$lib/server/chat/file-store"
import { fixtureSession } from "$lib/server/chat/file-test-support"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import type { ToolJob } from "$lib/server/tools/jobs/model"
import type { ToolResult } from "$lib/server/tools/types"
import { restartTestCoreOwner, testCoreOwnerDiagnostic } from "./test-core-owner"

const physical = vi.hoisted(() => ({
	video: vi.fn<(job: ToolJob | null, signal: AbortSignal) => Promise<ToolResult>>(),
}))
const fixture = vi.hoisted(() => ({ directory: "" }))
vi.mock("$lib/server/core/app-root", async (original) => {
	const actual = await original<typeof import("$lib/server/core/app-root")>()
	const { mediaTestApp } = await import("./native-video-test-support")
	fixture.directory = mediaTestApp(actual.appRoot())
	return { ...actual, appRoot: () => fixture.directory }
})
let backend: Awaited<ReturnType<typeof controlledVideoBackend>>
beforeAll(async () => {
	backend = await controlledVideoBackend(fixture.directory, (id, signal) =>
		physical.video(getToolJobStore().get(id), signal),
	)
})
afterAll(async () => {
	await backend.close()
	rmSync(fixture.directory, { recursive: true, force: true })
})
let finish: (() => void) | undefined
const releases: (() => void)[] = []
beforeEach(() => {
	physical.video.mockReset()
	finish = undefined
})
afterEach(async () => {
	finish?.()
	for (const release of releases.splice(0)) release()
	await stopToolJobs()
	expect(backend.errors).toEqual([])
	vi.restoreAllMocks()
})

async function parentRun() {
	const work = join(CLARA_DIR, "nested-work")
	const definition = join(PLAYBOOKS_DIR, "generate-clara-video")
	mkdirSync(definition, { recursive: true })
	mkdirSync(work, { recursive: true })
	writeFileSync(
		join(definition, "playbook.json"),
		JSON.stringify({ name: "Controlled video", runAs: "caller", cwd: work }),
	)
	writeFileSync(
		join(definition, "playbook.js"),
		'const result = await renderVideo({prompt:"Original nested video"}); await finish(result);',
	)
	await settingsMutation("write-device", {
		value: { ...loadDeviceSettings(), defaultModel: "fixture-model", mcpServers: [] },
	})
	const app = nativeRuntime
	const parent = `parent-${randomUUID()}`
	await publishRuntimeOperations([
		{
			method: "createPlaybookRun",
			args: [
				{
					id: parent,
					playbookId: "outer-playbook",
					mode: "manual",
					runAsUserId: "user-1",
					triggeringUserId: "user-1",
					status: "running",
				},
			],
		},
	])
	return { work, app, parent }
}

it.each([false, true])(
	"keeps nested JavaScript and its Go child alive across Core replacement, explicit parent=%s",
	async (explicit) => {
		const { work, app, parent } = await parentRun()
		const result = { ok: true, text: "Original nested output", data: { providerId: "accepted-once" } }
		physical.video.mockImplementation(
			() =>
				new Promise((resolve) => {
					finish = () => resolve(result)
				}),
		)
		const root = await enqueueToolJob({
			name: "generate_video",
			args: { prompt: "Original nested video" },
			callId: "nested-video",
			owner: {
				userId: "user-1",
				runId: parent,
				...(explicit ? { playbookRunId: parent } : {}),
				profile: "playbooks",
				workspace: work,
			},
			resources: [],
			dependencies: [],
		})
		const outcome = waitForToolJob(root.id)
		await vi.waitFor(() => expect(physical.video, testCoreOwnerDiagnostic()).toHaveBeenCalledOnce(), {
			timeout: 5000,
		})
		const child = physical.video.mock.calls[0][0]!
		const nested = app.getPlaybookRun(child.owner.runId)
		expect(child.name).toBe("video_render")
		expect(child.resources).toEqual(["host:gpu-b60"])
		expect(nested).toMatchObject({ playbookId: "generate-clara-video", status: "running" })
		expect(app.listPlaybookRunEvents(parent)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					eventType: "child_run",
					payload: { runId: child.owner.runId, playbookId: "generate-clara-video", callId: root.id },
				}),
			]),
		)
		expect(app.listPlaybookRunEvents(child.owner.runId)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ eventType: "tool_origin", payload: { jobId: root.id } }),
			]),
		)
		expect(getToolJobStore().get(root.id)?.status).toBe("running")
		await restartTestCoreOwner()
		expect(physical.video).toHaveBeenCalledOnce()
		finish!()
		expect(await outcome).toMatchObject({
			ok: true,
			data: {
				video_job_id: child.id,
				asset_id: expect.any(String) as unknown,
				thumbnail_asset_id: expect.any(String) as unknown,
			},
		})
		expect(app.getPlaybookRun(child.owner.runId)?.status).toBe("succeeded")
		expect(physical.video).toHaveBeenCalledOnce()
	},
	15000,
)

it("cancels the nested child without releasing its resource before the physical call settles", async () => {
	const { work, parent } = await parentRun()
	const raw = { ok: true, text: "Original provider settled" }
	physical.video
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = () => resolve(raw)
				}),
		)
		.mockResolvedValue(raw)
	const root = await enqueueToolJob({
		name: "generate_video",
		args: { prompt: "Original nested video" },
		callId: "nested-cancel",
		owner: { userId: "user-1", runId: parent, playbookRunId: parent, profile: "playbooks", workspace: work },
		resources: [],
		dependencies: [],
	})
	const outcome = waitForToolJob(root.id)
	await vi.waitFor(() => expect(physical.video, testCoreOwnerDiagnostic()).toHaveBeenCalledOnce(), { timeout: 5000 })
	const signal = physical.video.mock.calls[0][1]
	const competitor = await enqueueToolJob({
		name: "video_render",
		args: { prompt: "Next independent video" },
		callId: "next-video",
		owner: { userId: "user-1", runId: randomUUID(), workspace: work },
		resources: ["host:gpu-b60"],
		dependencies: [],
	})
	const next = waitForToolJob(competitor.id)
	expect(getToolJobStore().get(competitor.id)?.status).toBe("queued")
	await cancelToolJob(root.id)
	await vi.waitFor(() => expect(signal.aborted).toBe(true), { timeout: 5000 })
	expect(physical.video).toHaveBeenCalledOnce()
	expect(getToolJobStore().get(competitor.id)?.status).toBe("queued")
	finish!()
	expect(await next).toMatchObject({ ok: true, data: { video_job_id: competitor.id } })
	expect(await outcome).toMatchObject({ ok: false })
	expect(physical.video).toHaveBeenCalledTimes(2)
}, 15000)

it("leaves a worker slot for its nested child while ordinary native jobs fill the other slots", async () => {
	const { work, parent } = await parentRun()
	releases.push(() => writeFileSync(join(work, "ordinary-release"), "continue"))
	const sessionId = randomUUID()
	fixtureSession(chatStore(), sessionId)
	chatStore().update(sessionId, (chat) => {
		chat.metadata.meta.advanced_tools_enabled = true
	})
	const ordinary: ToolJob[] = []
	for (let index = 0; index < 7; index++) {
		ordinary.push(
			await enqueueToolJob({
				name: "run_shell",
				args: {
					cwd: work,
					command: `printf accepted > ordinary-${index}; while [ ! -f ordinary-release ]; do /bin/sleep 0.01; done; printf complete`,
				},
				callId: `ordinary-${index}`,
				owner: { userId: "user-1", sessionId, profile: "chat", runId: randomUUID(), workspace: work },
				resources: [],
				dependencies: [],
			}),
		)
	}
	await vi.waitFor(
		() =>
			expect(
				Array.from({ length: 7 }, (_, index) => existsSync(join(work, `ordinary-${index}`))),
				JSON.stringify(ordinary.map((job) => getToolJobStore().get(job.id))),
			).toEqual(Array(7).fill(true)),
		{ timeout: 5000 },
	)
	const raw = { ok: true, text: "Nested child used the available worker slot" }
	physical.video.mockResolvedValue(raw)
	const root = await enqueueToolJob({
		name: "generate_video",
		args: { prompt: "Original nested video" },
		callId: "nested-slot",
		owner: { userId: "user-1", runId: parent, playbookRunId: parent, profile: "playbooks", workspace: work },
		resources: [],
		dependencies: [],
	})
	expect(await waitForToolJob(root.id)).toMatchObject({
		ok: true,
		data: { video_job_id: physical.video.mock.calls[0][0]!.id },
	})
	expect(physical.video).toHaveBeenCalledOnce()
	for (const job of ordinary) expect(getToolJobStore().get(job.id)?.status).toBe("running")
}, 15000)

let phone: Awaited<ReturnType<typeof startTestPhoneDisplay>>
beforeAll(async () => {
	phone = await startTestPhoneDisplay({ online: true, mode: "media" })
})
afterAll(async () => {
	await phone?.close()
})
