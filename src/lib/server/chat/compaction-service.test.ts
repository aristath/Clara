import { afterEach, expect, it } from "vitest"
import { domainQueryAsync } from "../core/domain-client"
import { startChatCompaction, stopChatCompaction } from "./compaction-service"

afterEach(stopChatCompaction)

it("announces native startup once and permits a subsequent lifecycle", async () => {
	const first = startChatCompaction()
	expect(startChatCompaction()).toBe(first)
	await first
	await stopChatCompaction()
	await startChatCompaction()
})

it("leaves scheduling decisions with the native owner", async () => {
	await startChatCompaction()
	const result = await domainQueryAsync({ domain: "chat-background", command: "stop-compaction" })
	expect(result.error).toBeUndefined()
	expect(result.result).toBe(true)
})
