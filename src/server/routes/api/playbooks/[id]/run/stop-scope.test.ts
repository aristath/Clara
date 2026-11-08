import { beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({
	record: vi.fn(),
	cancel: vi.fn(),
	active: vi.fn(),
	stream: vi.fn(),
	streamById: vi.fn(),
}))
vi.mock("$lib/server/core/app-store", () => ({ getAppHandle: () => ({ getPlaybookRun: mocks.record }) }))
vi.mock("$lib/server/playbooks/manual-runs", () => ({
	activeStreamIdForPlaybook: mocks.active,
	cancelManualPlaybookRun: mocks.cancel,
	ManualPlaybookRunError: class extends Error {},
	startManualPlaybookRun: vi.fn(),
	streamManualPlaybookRun: mocks.stream,
	streamManualPlaybookRunById: mocks.streamById,
}))
import { DELETE, GET } from "./route"
import { LIVE_RECEIPT_HEADER } from "@clara/shared"
beforeEach(() => {
	mocks.record.mockReset()
	mocks.cancel.mockReset()
	mocks.active.mockReturnValue("newer")
	mocks.cancel.mockReturnValue(true)
	mocks.stream
		.mockReset()
		.mockImplementation(() =>
			mocks.active() ? new Response("accepted stream") : new Response(null, { status: 204 }),
		)
	mocks.streamById.mockReset().mockImplementation(() => new Response("accepted stream"))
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

function read(receipt = false) {
	return GET({
		params: { id: "daily" },
		locals: { userId: "user-1" },
		request: new Request("http://test/api/playbooks/daily/run", {
			headers: receipt ? { [LIVE_RECEIPT_HEADER]: "1" } : {},
		}),
	} as unknown as Parameters<typeof GET>[0])
}
it("hides foreign or mismatched runs from both stream and receipt readers", async () => {
	for (const record of [
		{ id: "newer", playbookId: "daily", runAsUserId: "user-2", triggeringUserId: "user-2" },
		{ id: "newer", playbookId: "another", runAsUserId: "clara" },
		null,
	]) {
		mocks.record.mockReturnValue(record)
		expect(read().status).toBe(204)
		expect(await read(true).json()).toEqual({ playbookRunId: null })
	}
	expect(mocks.stream).not.toHaveBeenCalled()
	expect(mocks.streamById).not.toHaveBeenCalled()
})
it("streams the authorized run identity for shared, owned and initiated runs", async () => {
	for (const record of [
		{ id: "newer", playbookId: "daily", runAsUserId: "clara" },
		{ id: "newer", playbookId: "daily", runAsUserId: "user-1", triggeringUserId: "user-2" },
		{ id: "newer", playbookId: "daily", runAsUserId: "user-2", triggeringUserId: "user-1" },
	]) {
		mocks.record.mockReturnValue(record)
		expect(await read().text()).toBe("accepted stream")
		expect(await read(true).json()).toEqual({ playbookRunId: "newer" })
		expect(mocks.streamById).toHaveBeenLastCalledWith("newer")
	}
	expect(mocks.stream).not.toHaveBeenCalled()
})
it("returns no stream or receipt when there is no active run", async () => {
	mocks.active.mockReturnValue(null)
	expect(read().status).toBe(204)
	expect(await read(true).json()).toEqual({ playbookRunId: null })
	expect(mocks.record).not.toHaveBeenCalled()
	expect(mocks.stream).not.toHaveBeenCalled()
	expect(mocks.streamById).not.toHaveBeenCalled()
})
