import { expect, it } from "vitest"
import { textContent } from "@clara/shared"
import { chatStore } from "./file-store"
import { fixtureSession } from "./file-test-support"
import { runWithUserContext } from "../core/users"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { queueChatMessage, trySteerChatMessage, getChatQueueState } from "./message-queue"
import { queueReceipt, queueQuery } from "./queue-store"
import { createPersistentChatRun, finishRun, drainSteeringQueue, emitRunSteer, type ChatRun } from "./run-state"

it("keeps original input out of steering and deduplicates a steer while delivery is in flight", () =>
	runWithUserContext("queue-steer-invariant", () => {
		fixtureSession(chatStore(), "a")
		const input = { sessionId: "a", requestId: "original", content: textContent("First") }
		const receipt = queueChatMessage(input)
		const claim = getToolJobStore().files.request<{ run: { runId: string } }>("queuePlan", {
			sessionId: "a",
			privateEnabled: true,
		}).run
		const run = createPersistentChatRun("a", claim.runId)
		try {
			expect(trySteerChatMessage(input)).toBe(queueReceipt("original")!.message_id)
			expect(run.steeringQueue).toEqual([])
			const steer = { sessionId: "a", requestId: "steer", content: textContent("Next") }
			const messageId = trySteerChatMessage(steer)!
			expect(drainSteeringQueue(run).map((message) => message.messageId)).toEqual([messageId])
			expect(trySteerChatMessage(steer)).toBe(messageId)
			expect(run.steeringQueue).toEqual([])
			expect(getChatQueueState("a").pendingSteerIds).toEqual([messageId])
			emitRunSteer(run, [messageId], run.assistantMessageId)
			expect(getChatQueueState("a").pendingSteerIds).toEqual([])
			expect(trySteerChatMessage(steer)).toBe(messageId)
			expect(run.steeringQueue).toEqual([])
			expect(queueReceipt("original")?.id).toBe(receipt.id)
		} finally {
			finishRun(run, "cancelled")
		}
	}))
it("isolates identical conversation, queue and request identities across accounts", () => {
	const runs: ChatRun[] = []
	try {
		for (const user of ["queue-account-a", "queue-account-b"])
			runWithUserContext(user, () => {
				fixtureSession(chatStore(), "same")
				queueChatMessage({ sessionId: "same", requestId: "same", content: textContent(user) })
				const claim = getToolJobStore().files.request<{
					run: { runId: string; body: { messages: { content: unknown }[] } }
				}>("queuePlan", { sessionId: "same", privateEnabled: true }).run
				expect(claim.body.messages[0].content).toEqual(textContent(user))
				runs.push(createPersistentChatRun("same", claim.runId))
			})
		expect(runs[0].id).not.toBe(runs[1].id)
		for (const [index, user] of ["queue-account-a", "queue-account-b"].entries())
			runWithUserContext(user, () => {
				expect(queueReceipt("same")?.run_id).toBe(runs[index].id)
				expect(queueQuery<{ id: number }[]>("session", { sessionId: "same" })).toHaveLength(1)
			})
	} finally {
		for (const run of runs) runWithUserContext(run.userId, () => finishRun(run, "cancelled"))
	}
})
