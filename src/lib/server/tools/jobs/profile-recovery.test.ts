import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest"
import { mkdirSync, renameSync, rmSync } from "node:fs"
const backend = vi.hoisted(() => ({ execute: vi.fn(), poll: vi.fn() }))
vi.mock("../../core/users", async (original) => ({
	...(await original<typeof import("../../core/users")>()),
	loadProfiles: () => Promise.resolve([]),
}))
vi.mock("./backend", () => ({ executeDetachedTool: backend.execute, pollExternalJobs: backend.poll }))
vi.mock("../../chat/tool-job-delivery", () => ({ deliverToolJob: () => Promise.resolve(false) }))
import { currentUserId, runWithUserContext } from "../../core/users"
import { USERS_DIR } from "../../core/paths"
import { chatStore } from "../../chat/file-store"
import { fixtureSession } from "../../chat/file-test-support"
import { getToolJobStore } from "./runtime-store"
import { closeJobFiles } from "./files"
import { enqueueToolJob, getToolJobExecutor, existingToolJobExecutor, startToolJobs, stopToolJobs } from "./service"

beforeEach(() => {
	vi.useFakeTimers()
	mkdirSync(USERS_DIR, { recursive: true })
	if (!chatStore().read("chat")) fixtureSession(chatStore(), "chat")
	backend.execute.mockReset().mockResolvedValue({ ok: true, text: "controlled" })
	backend.poll.mockReset().mockResolvedValue(null)
})
afterEach(async () => {
	await stopToolJobs()
	closeJobFiles()
	vi.restoreAllMocks()
	vi.useRealTimers()
})
afterAll(() => {
	expect(USERS_DIR).toContain("clara-unit-home-")
	rmSync(USERS_DIR, { recursive: true, force: true })
})
function request(callId: string, resources: string[]) {
	return {
		name: "controlled",
		args: {},
		callId,
		resources,
		dependencies: [],
		owner: {
			userId: currentUserId(),
			sessionId: "chat",
			messageId: 1,
			runId: "profile-proof",
			workspace: "/fixture",
		},
	}
}

it("restores reservations from an unlisted profile's current chat/action storage before dispatch", async () => {
	runWithUserContext("orphan-proof", () => {
		fixtureSession(chatStore(), "chat")
		const store = getToolJobStore()
		const job = store.create({ ...request("video", ["profile-proof:gpu"]), name: "video_render" })
		store.claim(job.id)
		store.pending(job.id, [{ kind: "video", id: "owned remote" }], { ok: true, text: "already accepted" })
	})
	const queued = getToolJobStore().create(request("image", ["profile-proof:gpu"]))
	getToolJobExecutor()
	startToolJobs()
	await vi.advanceTimersByTimeAsync(0)
	expect(runWithUserContext("orphan-proof", existingToolJobExecutor)).toBeDefined()
	expect(getToolJobStore().getMetadata(queued.id)?.status).toBe("queued")
	expect(backend.execute).not.toHaveBeenCalled()
})

it("keeps resource admission closed after failed discovery while unrelated work proceeds", async () => {
	const held = USERS_DIR + ".held"
	renameSync(USERS_DIR, held)
	const warning = vi.spyOn(console, "error").mockImplementation(() => undefined)
	try {
		startToolJobs()
		await vi.advanceTimersByTimeAsync(0)
		expect(warning).toHaveBeenCalled()
	} finally {
		renameSync(held, USERS_DIR)
	}
	const waiting = enqueueToolJob(request("waiting", ["profile-proof:filesystem"]))
	const healthy = enqueueToolJob(request("healthy", []))
	await vi.advanceTimersByTimeAsync(0)
	expect(getToolJobStore().getMetadata(waiting.id)?.status).toBe("queued")
	expect(getToolJobStore().getMetadata(healthy.id)?.status).toBe("succeeded")
	expect(backend.execute).toHaveBeenCalledOnce()
	await vi.advanceTimersByTimeAsync(3000)
	await vi.waitFor(() => expect(getToolJobStore().getMetadata(waiting.id)?.status).toBe("succeeded"), {
		timeout: 2000,
	})
	expect(backend.execute).toHaveBeenCalledTimes(2)
})
