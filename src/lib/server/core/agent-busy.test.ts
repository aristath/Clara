import { describe, expect, it } from "vitest"
import { beginAgentWork, beginAgentWorkWhenIdle, isAgentBusy, listAgentWork, readAgentBusyState } from "./agent-busy"

describe("agent-busy", () => {
	it("tracks active local LLM work", () => {
		expect(isAgentBusy({ latestChatMessageAt: null })).toBe(false)

		const finishChat = beginAgentWork("chat", "c1", 1000)
		const finishTask = beginAgentWork("playbook", "p1", 2000)

		expect(isAgentBusy({ latestChatMessageAt: null })).toBe(true)
		expect(listAgentWork()).toEqual([
			{ kind: "chat", id: "c1", startedAt: 1000 },
			{ kind: "playbook", id: "p1", startedAt: 2000 },
		])

		finishChat()
		expect(isAgentBusy({ latestChatMessageAt: null })).toBe(true)
		finishTask()
		expect(isAgentBusy({ latestChatMessageAt: null })).toBe(false)
		finishTask()
		expect(isAgentBusy({ latestChatMessageAt: null })).toBe(false)
	})

	it("treats recent chat messages as busy", () => {
		expect(
			readAgentBusyState({
				now: 10_000,
				recentChatBusyMs: 1_000,
				latestChatMessageAt: 9_500,
			}),
		).toMatchObject({
			busy: true,
			recentChat: {
				latestMessageAt: 9_500,
				busyUntil: 10_500,
				remainingMs: 500,
			},
		})

		expect(
			isAgentBusy({
				now: 10_501,
				recentChatBusyMs: 1_000,
				latestChatMessageAt: 9_500,
			}),
		).toBe(false)
	})

	it("waits for active work before acquiring task work", async () => {
		const finishChat = beginAgentWork("chat", "c1", 1000)
		let acquired = false
		const pending = beginAgentWorkWhenIdle("playbook", "p1", {
			pollMs: 5,
			latestChatMessageAt: () => null,
		}).then((finish) => {
			acquired = true
			return finish
		})

		await Promise.resolve()
		expect(acquired).toBe(false)

		finishChat()
		const finishTask = await pending
		expect(acquired).toBe(true)
		expect(isAgentBusy({ latestChatMessageAt: null })).toBe(true)

		finishTask()
		expect(isAgentBusy({ latestChatMessageAt: null })).toBe(false)
	})

	it("only lets one waiter acquire work when the agent becomes idle", async () => {
		const finishChat = beginAgentWork("chat", "c1", 1000)
		const releases: (() => void)[] = []
		const waitOptions = { pollMs: 1, latestChatMessageAt: () => null }
		const first = beginAgentWorkWhenIdle("playbook", "p1", waitOptions).then((release) => {
			releases.push(release)
			return release
		})
		const second = beginAgentWorkWhenIdle("playbook", "p2", waitOptions).then((release) => {
			releases.push(release)
			return release
		})

		await Promise.resolve()
		expect(releases).toHaveLength(0)

		finishChat()
		await new Promise((resolve) => setTimeout(resolve, 5))
		expect(releases).toHaveLength(1)
		expect(isAgentBusy({ latestChatMessageAt: null })).toBe(true)

		releases[0]()
		await new Promise((resolve) => setTimeout(resolve, 5))
		expect(releases).toHaveLength(2)

		releases[1]()
		await Promise.all([first, second])
		expect(isAgentBusy({ latestChatMessageAt: null })).toBe(false)
	})

	it("waits for the recent chat quiet period before acquiring work", async () => {
		let now = 10_000
		let acquired = false
		const pending = beginAgentWorkWhenIdle("playbook", "p1", {
			now: () => now,
			recentChatBusyMs: 100,
			latestChatMessageAt: () => 9_950,
			pollMs: 1,
		}).then((finish) => {
			acquired = true
			return finish
		})

		await new Promise((resolve) => setTimeout(resolve, 5))
		expect(acquired).toBe(false)

		now = 10_051
		const finishTask = await pending
		expect(acquired).toBe(true)
		finishTask()
	})

	it("aborts while waiting for the agent to become idle", async () => {
		const finishChat = beginAgentWork("chat", "c1", 1000)
		const controller = new AbortController()
		const pending = beginAgentWorkWhenIdle("playbook", "p1", {
			signal: controller.signal,
			pollMs: 5,
			latestChatMessageAt: () => null,
		})

		controller.abort()
		await expect(pending).rejects.toMatchObject({ name: "AbortError" })
		finishChat()
	})
})

it("lets foreground work and compaction proceed while inner thinking is active", () => {
	const finish = beginAgentWork("inner", "inner-test")
	expect(listAgentWork()).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "inner" })]))
	expect(readAgentBusyState({ latestChatMessageAt: null }).busy).toBe(false)
	finish()
})
