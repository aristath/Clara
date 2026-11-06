import { beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ record: vi.fn(), cancel: vi.fn(), active: vi.fn() }))
vi.mock("$lib/server/core/app-store", () => ({ getAppHandle: () => ({ getPlaybookRun: mocks.record }) }))
vi.mock("$lib/server/playbooks/manual-runs", () => ({
	activeStreamIdForPlaybook: mocks.active,
	cancelManualPlaybookRun: mocks.cancel,
	ManualPlaybookRunError: class extends Error {},
	startManualPlaybookRun: vi.fn(),
	streamManualPlaybookRun: vi.fn(),
	streamManualPlaybookRunById: vi.fn(),
}))
import { DELETE } from "./route"
beforeEach(() => {
	mocks.record.mockReset()
	mocks.cancel.mockReset()
	mocks.active.mockReturnValue("newer")
	mocks.cancel.mockReturnValue(true)
})
function stop(query = "") {
	return DELETE({
		params: { id: "daily" },
		locals: { userId: "user-1" },
		url: new URL("http://test/api/playbooks/daily/run" + query),
	} as unknown as Parameters<typeof DELETE>[0])
}
it("targets the selected run even if a newer run has become active", () => {
	mocks.record.mockReturnValue({ id: "older", playbookId: "daily", runAsUserId: "clara" })
	expect(stop("?runId=older").status).toBe(204)
	expect(mocks.cancel).toHaveBeenCalledWith("daily", "older")
	expect(mocks.active).not.toHaveBeenCalled()
})
it("rejects foreign private runs and mismatched playbooks before cancellation", () => {
	mocks.record.mockReturnValue({ id: "private", playbookId: "daily", runAsUserId: "user-2", triggeringUserId: "user-2" })
	expect(stop("?runId=private").status).toBe(404)
	expect(stop().status).toBe(404)
	mocks.record.mockReturnValue({ id: "other", playbookId: "another", runAsUserId: "clara" })
	expect(stop("?runId=other").status).toBe(404)
	mocks.record.mockReturnValue(null)
	expect(stop("?runId=missing").status).toBe(404)
	expect(mocks.cancel).not.toHaveBeenCalled()
})
