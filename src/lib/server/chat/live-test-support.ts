import { afterEach, expect, vi } from "vitest"
import { createInterface } from "node:readline"
import { renameSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { openDomainStream } from "../core/domain-stream"
import { getChatRun, type ChatRun } from "./run-state"
import { runWithUserContext } from "../core/users"
import type { ChatStreamEvent } from "../../../../apps/clara-ui/src/browser/index.js"

const observers = new Set<() => Promise<void>>()
afterEach(async () => {
	await Promise.all([...observers].map((stop) => stop()))
})

/** Remove the actual observed source while the Go owner retries its write. */
export async function recoverUnavailableChat<T>(run: ChatRun, action: () => Promise<T>, check: () => unknown) {
	const displaced = `${run.directory}.unavailable-${crypto.randomUUID()}`
	renameSync(run.directory, displaced)
	let settled = false
	const pending = action()
	void pending.then(
		() => {
			settled = true
		},
		() => {
			settled = true
		},
	)
	try {
		await sleep(300)
		expect(settled).toBe(false)
		await check()
	} finally {
		renameSync(displaced, run.directory)
	}
	return pending
}

/** Exercise the actual native producer instead of recreating an event bus in tests. */
export async function observeChatRun(
	run: ChatRun,
	listener: (event: ChatStreamEvent | null, index?: number) => unknown,
	after = -1,
) {
	const controller = new AbortController()
	const incoming = await openDomainStream(
		"/_clara/live/run",
		{ user: run.userId, id: run.id, events: "1", afterEventIndex: String(after) },
		controller.signal,
	)
	let cursor = after,
		ended = false,
		failure: unknown
	const lines = createInterface({ input: incoming, crlfDelay: Infinity })
	const receiving = (async () => {
		try {
			for await (const line of lines) {
				if (!line.trim()) continue
				const frame = JSON.parse(line) as (ChatStreamEvent & { eventIndex: number }) | { type: "stream_end" }
				if (frame.type === "stream_end") {
					await listener(null, undefined)
					ended = true
					break
				}
				const { eventIndex, ...event } = frame
				await listener(event, eventIndex)
				cursor = eventIndex
			}
		} catch (error) {
			if (!controller.signal.aborted) failure = error
		} finally {
			lines.close()
			incoming.destroy()
		}
	})()
	const stop = async () => {
		observers.delete(stop)
		controller.abort()
		lines.close()
		incoming.destroy()
		await receiving
	}
	observers.add(stop)
	return {
		stop,
		async flush() {
			const state = runWithUserContext(run.userId, () => getChatRun(run.id, null))!
			const deadline = vi.getRealSystemTime() + 3000
			for (;;) {
				if (failure) throw new Error("Native run observer failed", { cause: failure })
				if (cursor >= state.streamEvents.length - 1 && (state.status === "running" || ended)) return
				if (vi.getRealSystemTime() >= deadline)
					throw new Error(
						`Native run observer did not reach ${state.streamEvents.length - 1}; received ${cursor}`,
					)
				await sleep(1)
			}
		},
	}
}
