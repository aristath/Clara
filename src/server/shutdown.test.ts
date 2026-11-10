import { EventEmitter } from "node:events"
import { afterEach, expect, it, vi } from "vitest"
import { installServerShutdownHandlers } from "./shutdown"

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

it.each(["SIGINT", "SIGTERM"])("drains the server once before exiting on %s", async (signal) => {
	const host = Object.assign(new EventEmitter(), { exit: vi.fn() })
	let finish!: () => void
	const close = vi.fn(
		() =>
			new Promise<void>((resolve) => {
				finish = resolve
			}),
	)
	installServerShutdownHandlers({ close, playbooksDrained: Promise.resolve() }, host)
	host.emit(signal)
	host.emit("SIGTERM")
	expect(close).toHaveBeenCalledOnce()
	expect(host.exit).not.toHaveBeenCalled()
	finish()
	await vi.waitFor(() => expect(host.exit).toHaveBeenCalledExactlyOnceWith(0))
})

it("reports shutdown failure and exits unsuccessfully", async () => {
	const host = Object.assign(new EventEmitter(), { exit: vi.fn() })
	const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
	installServerShutdownHandlers(
		{ close: () => Promise.reject(new Error("cannot drain")), playbooksDrained: Promise.resolve() },
		host,
	)
	host.emit("SIGTERM")
	await vi.waitFor(() => expect(host.exit).toHaveBeenCalledExactlyOnceWith(1))
	expect(log).toHaveBeenCalledWith("Clara shutdown failed:", "cannot drain")
})

it("bounds shutdown when a connection or background handler cannot finish", async () => {
	vi.useFakeTimers()
	const host = Object.assign(new EventEmitter(), { exit: vi.fn() })
	installServerShutdownHandlers(
		{ close: () => new Promise(() => undefined), playbooksDrained: Promise.resolve() },
		host,
	)
	host.emit("SIGTERM")
	await vi.advanceTimersByTimeAsync(24_999)
	expect(host.exit).not.toHaveBeenCalled()
	await vi.advanceTimersByTimeAsync(1)
	expect(host.exit).toHaveBeenCalledExactlyOnceWith(1)
})

it("clears the shutdown deadline after a successful drain", async () => {
	vi.useFakeTimers()
	const host = Object.assign(new EventEmitter(), { exit: vi.fn() })
	installServerShutdownHandlers({ close: () => Promise.resolve(), playbooksDrained: Promise.resolve() }, host)
	host.emit("SIGTERM")
	await vi.advanceTimersByTimeAsync(25_000)
	expect(host.exit).toHaveBeenCalledExactlyOnceWith(0)
})

it("preserves useful playbooks beyond the connection-cleanup budget, then bounds only closing connections", async () => {
	vi.useFakeTimers()
	const host = Object.assign(new EventEmitter(), { exit: vi.fn() })
	const playbooks = Promise.withResolvers<void>()
	const closing = Promise.withResolvers<void>()
	installServerShutdownHandlers({ close: () => closing.promise, playbooksDrained: playbooks.promise }, host)
	host.emit("SIGTERM")
	await vi.advanceTimersByTimeAsync(60_000)
	expect(host.exit).not.toHaveBeenCalled()
	playbooks.resolve()
	await vi.advanceTimersByTimeAsync(24_999)
	expect(host.exit).not.toHaveBeenCalled()
	await vi.advanceTimersByTimeAsync(1)
	expect(host.exit).toHaveBeenCalledExactlyOnceWith(1)
	closing.resolve()
})
