import { afterEach, beforeEach, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
	users: ["user-1", "clara"],
	inventory: vi.fn(),
	jobs: [
		{
			id: "job-run",
			owner: { runId: "parent-run", parentJobId: "parent-job" },
			callOutcomeIds: ["completed-child"],
		},
	],
	check: vi.fn(),
	prune: vi.fn(() => 2),
}))
vi.mock("./interpretation-engine", () => ({ interpretationCall: mocks.inventory }))
vi.mock("../core/paths", () => ({ CLARA_DIR: "/runtime", USERS_DIR: "/runtime/users" }))
vi.mock("../tools/jobs/runtime-store", () => ({
	getToolJobStore: () => ({
		files: {
			requireInventory: mocks.check,
			list: () => mocks.jobs,
		},
	}),
}))
vi.mock("./runtime-files/files", () => ({ playbookFiles: () => "writer" }))
vi.mock("./runtime-files/retention", () => ({ prunePlaybookHistory: mocks.prune }))

beforeEach(() => {
	vi.resetModules()
	vi.clearAllMocks()
	vi.useFakeTimers()
	mocks.check.mockReset()
	mocks.inventory.mockReturnValue(mocks.users)
})
afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

it("protects pending tool-job owners and completed child calls across user profiles", async () => {
	const { cleanupPlaybookHistory } = await import("./cleanup")
	expect(cleanupPlaybookHistory(123)).toBe(2)
	expect(mocks.check).toHaveBeenCalledTimes(4)
	expect(mocks.prune).toHaveBeenCalledWith(
		"writer",
		new Set(["job-run", "parent-run", "parent-job", "completed-child"]),
		123,
	)
})

it("runs on startup and every five minutes, and stops with Core", async () => {
	const { startPlaybookCleanup, stopPlaybookCleanup } = await import("./cleanup")
	startPlaybookCleanup()
	startPlaybookCleanup()
	expect(mocks.prune).toHaveBeenCalledTimes(1)
	vi.advanceTimersByTime(5 * 60 * 1000)
	expect(mocks.prune).toHaveBeenCalledTimes(2)
	stopPlaybookCleanup()
	vi.advanceTimersByTime(10 * 60 * 1000)
	expect(mocks.prune).toHaveBeenCalledTimes(2)
})

it("defers cleanup if a tool-job inventory cannot be read, and retries later", async () => {
	const { startPlaybookCleanup, stopPlaybookCleanup } = await import("./cleanup")
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	mocks.check.mockImplementationOnce(() => {
		throw new Error("Unreadable job")
	})
	startPlaybookCleanup()
	expect(mocks.prune).not.toHaveBeenCalled()
	vi.advanceTimersByTime(5 * 60 * 1000)
	expect(mocks.prune).toHaveBeenCalledTimes(1)
	stopPlaybookCleanup()
})

it("does not start if asynchronous startup recovery finishes after shutdown", async () => {
	const { startPlaybookCleanup, stopPlaybookCleanup } = await import("./cleanup")
	stopPlaybookCleanup()
	startPlaybookCleanup()
	vi.advanceTimersByTime(5 * 60 * 1000)
	expect(mocks.prune).not.toHaveBeenCalled()
})

it("retains history when the user directory inventory is unavailable and retries later", async () => {
	const { startPlaybookCleanup, stopPlaybookCleanup } = await import("./cleanup")
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	mocks.inventory.mockImplementationOnce(() => {
		throw new Error("User inventory unavailable")
	})
	startPlaybookCleanup()
	expect(mocks.prune).not.toHaveBeenCalled()
	vi.advanceTimersByTime(5 * 60 * 1000)
	expect(mocks.prune).toHaveBeenCalledOnce()
	stopPlaybookCleanup()
})
