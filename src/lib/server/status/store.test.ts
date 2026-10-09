import { beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ write: vi.fn(), read: vi.fn(), emit: vi.fn() }))
vi.mock("$lib/server/core/app-db", () => ({
	getAppHandle: () => ({ setAppSetting: mocks.write, getAppSetting: mocks.read }),
}))
vi.mock("$lib/server/observability/activity", () => ({ emitActivity: mocks.emit }))
import { setClaraStatus } from "./store"
beforeEach(() => vi.clearAllMocks())
it("publishes presence only after persistence succeeds", () => {
	expect(setClaraStatus(" Thinking ", 10)).toEqual({ text: "Thinking", updatedAt: 10 })
	expect(mocks.emit).toHaveBeenCalledWith({
		type: "status.updated",
		scope: "status",
		status: { text: "Thinking", updatedAt: 10 },
	})
	expect(mocks.write.mock.invocationCallOrder[0]).toBeLessThan(mocks.emit.mock.invocationCallOrder[0])
	mocks.emit.mockClear()
	mocks.write.mockImplementationOnce(() => {
		throw new Error("storage failure")
	})
	expect(() => setClaraStatus("Failed")).toThrow("storage failure")
	expect(mocks.emit).not.toHaveBeenCalled()
})
