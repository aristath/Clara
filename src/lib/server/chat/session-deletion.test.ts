import { controlledVideoBackend } from "../../../server/native-video-test-support"
import { deleteChatSession } from "../../../server/test-conversation-api"
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest"
import { existsSync, rmSync } from "node:fs"
import { runWithUserContext, currentUserId } from "../core/users"
import { chatStore } from "./file-store"
import { createChatSession } from "./sessions"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { cancelToolJob, startToolJobs, stopToolJobs } from "../tools/jobs/service"

const physical = vi.hoisted(() => ({ cancel: vi.fn<(id: string) => Promise<void>>() }))
const fixture = vi.hoisted(() => ({ directory: "" }))
vi.mock("$lib/server/core/app-root", async (original) => {
	const actual = await original<typeof import("$lib/server/core/app-root")>()
	const { mediaTestApp } = await import("../../../server/native-video-test-support")
	fixture.directory = mediaTestApp(actual.appRoot())
	return { ...actual, appRoot: () => fixture.directory }
})
let backend: Awaited<ReturnType<typeof controlledVideoBackend>>
beforeAll(async () => {
	backend = await controlledVideoBackend(
		fixture.directory,
		() => Promise.reject(new Error("Deletion submitted a new video")),
		(id) => physical.cancel(id),
	)
})
afterAll(async () => {
	await backend.close()
	rmSync(fixture.directory, { recursive: true, force: true })
})
const releases: (() => void)[] = []
afterEach(async () => {
	for (const release of releases.splice(0)) release()
	await stopToolJobs()
	expect(backend.errors).toEqual([])
	vi.resetAllMocks()
})

// Active and archived native-action deletion, stale writers and late callbacks
// are covered by TestConversationDeleteKeepsActiveAndArchivedFilesUntilAcceptedActionSettles.

it("shares an in-flight external cancellation and preserves the file until cancellation succeeds", async () => {
	await runWithUserContext("delete-external", async () => {
		const session = createChatSession("Accepted external work")
		const path = chatStore().path(session.id)
		let fail = true
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const cancelExternal = vi.fn(async () => {
			if (fail) throw new Error("Provider unavailable")
			await gate
			backend.cancelled("accepted-handle")
		})
		physical.cancel.mockImplementation(cancelExternal)

		releases.push(release)
		const store = getToolJobStore()
		const job = store.create({
			name: "video_render",
			args: {},
			callId: "external",
			owner: { userId: currentUserId(), sessionId: session.id, runId: "external-test", workspace: "/tmp" },
			resources: [],
			dependencies: [],
		})
		store.claim(job.id)
		store.pending(job.id, [{ kind: "video", id: "accepted-handle" }], { ok: true, text: "Accepted" })
		backend.pending("accepted-handle")
		startToolJobs()
		await expect(deleteChatSession(session.id)).rejects.toMatchObject({ status: 503 })
		expect(existsSync(path)).toBe(true)
		const failedAttempts = cancelExternal.mock.calls.length
		fail = false
		await vi.waitFor(() => expect(cancelExternal.mock.calls.length).toBeGreaterThan(failedAttempts), {
			timeout: 5000,
		})
		const acceptedAttempt = cancelExternal.mock.calls.length
		const first = cancelToolJob(job.id)
		const second = cancelToolJob(job.id)
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(cancelExternal).toHaveBeenCalledTimes(acceptedAttempt)
		expect(existsSync(path)).toBe(true)
		release()
		await Promise.all([first, second])
		await vi.waitFor(() => expect(existsSync(path)).toBe(false), { timeout: 5000 })
	})
})
