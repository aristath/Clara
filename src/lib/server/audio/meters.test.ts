import { beforeEach, afterEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ call: vi.fn(), request: vi.fn() }))
vi.mock("./engine", () => ({ audioCall: mocks.call, audioRequest: mocks.request }))
let meters: typeof import("./meters")
beforeEach(async () => {
	vi.useFakeTimers()
	vi.resetModules()
	vi.resetAllMocks()
	mocks.call.mockReturnValue({ input: {}, output: {} })
	mocks.request.mockImplementation((op) =>
		Promise.resolve(
			op === "levels"
				? { input: { "user-1": { peak: 0.5, available: true } }, output: { "user-1": { peak: 0.75, available: true } } }
				: null,
		),
	)
	meters = await import("./meters")
})
afterEach(async () => {
	meters.shutdownMeter("input")
	meters.shutdownMeter("output")
	await Promise.resolve()
	vi.clearAllTimers()
	vi.useRealTimers()
})
it("forwards numeric levels only to subscribed users and shares one publication timer", async () => {
	const input = vi.fn(),
		output = vi.fn(),
		other = vi.fn()
	const off = meters.subscribeMeter("input", "user-1", input)
	const offOutput = meters.subscribeMeter("output", "user-1", output)
	const offOther = meters.subscribeMeter("input", "other", other)
	await vi.advanceTimersByTimeAsync(50)
	expect(input).toHaveBeenLastCalledWith({ peak: 0.5, available: true })
	expect(output).toHaveBeenLastCalledWith({ peak: 0.75, available: true })
	expect(other).toHaveBeenLastCalledWith({ peak: 0, available: false })
	expect(vi.getTimerCount()).toBe(1)
	off()
	off()
	offOutput()
	offOther()
	await Promise.resolve()
	expect(vi.getTimerCount()).toBe(0)
})
it("reads the current capture before its first subscription is configured", () => {
	mocks.call.mockReturnValue({ input: { "user-1": { peak: 0.5, available: true } }, output: {} })
	const level = vi.fn()
	const off = meters.subscribeMeter("input", "user-1", level)
	expect(mocks.call).toHaveBeenCalledWith("levels", { userId: "user-1" })
	expect(level).toHaveBeenCalledWith({ peak: 0.5, available: true })
	off()
})
it("recovers desired subscriptions after a native failure and clears stale peaks", async () => {
	let broken = true
	mocks.request.mockImplementation((op) =>
		op === "levels" && broken
			? Promise.reject(new Error("worker lost"))
			: Promise.resolve(op === "levels" ? { input: { "user-1": { peak: 0.25, available: true } }, output: {} } : null),
	)
	const level = vi.fn()
	const off = meters.subscribeMeter("input", "user-1", level)
	await vi.advanceTimersByTimeAsync(50)
	expect(level).toHaveBeenLastCalledWith({ peak: 0, available: false })
	broken = false
	await vi.advanceTimersByTimeAsync(1000)
	expect(level).toHaveBeenLastCalledWith({ peak: 0.25, available: true })
	expect(mocks.request).toHaveBeenCalledWith("meter-users", { inputUsers: ["user-1"], outputUsers: [] })
	off()
})
it("closes each client once without affecting the other meter", () => {
	const inputClose = vi.fn(),
		outputClose = vi.fn()
	meters.subscribeMeter("input", "user-1", vi.fn(), inputClose)
	meters.subscribeMeter("output", "user-1", vi.fn(), outputClose)
	meters.shutdownMeter("input")
	meters.shutdownMeter("input")
	expect(inputClose).toHaveBeenCalledOnce()
	expect(outputClose).not.toHaveBeenCalled()
	expect(vi.getTimerCount()).toBe(1)
	meters.shutdownMeter("output")
	expect(outputClose).toHaveBeenCalledOnce()
	expect(vi.getTimerCount()).toBe(0)
})
it("does not retain a reader disconnected during its initial update", () => {
	const closed = vi.fn()
	const off = meters.subscribeMeter(
		"input",
		"user-1",
		() => {
			throw new Error("closed")
		},
		closed,
	)
	off()
	expect(closed).toHaveBeenCalledOnce()
	expect(vi.getTimerCount()).toBe(0)
	expect(mocks.request).not.toHaveBeenCalled()
})
