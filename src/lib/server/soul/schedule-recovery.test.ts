import { afterEach, expect, it, vi } from "vitest"
import { readFileSync, writeFileSync } from "node:fs"
import { coreSoul, normalizeContent } from "@clara/shared"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { saveSoulDefinition } from "../core/identity"
import { runWithUserContext } from "../core/users"
import { runScheduledSoulUpdates } from "./update"

vi.mock("../core/users", async (original) => ({
	...(await original<typeof import("../core/users")>()),
	loadProfiles: () =>
		Promise.resolve([
			{ id: "schedule-broken", label: "Broken" },
			{ id: "schedule-healthy", label: "Healthy" },
		]),
}))
vi.mock("../core/settings", () => ({ loadDeviceSettings: () => ({ defaultModel: "controlled-model" }) }))
vi.mock("../integrations/llm", () => ({ createLLMClient: () => ({}) }))
const responses = ["SUMMARIES", "NO_CHANGE_WARRANTED: Already reflected"]
vi.mock("../llm/loop-protected-chat", () => ({
	createLoopProtectedChatCompletion: () =>
		Promise.resolve({ choices: [{ message: { content: responses.shift() } }] }),
}))
afterEach(() => vi.restoreAllMocks())

it("continues scheduled healthy-profile work while preserving an unavailable profile's bytes", async () => {
	for (const user of ["schedule-broken", "schedule-healthy"]) {
		await runWithUserContext(user, async () => {
			const files = chatStore()
			fixtureSession(files, "chat")
			const chat = files.read("chat")!
			for (let id = 1; id <= 100; id++)
				chat.messages.push({
					id,
					session_id: "chat",
					role: "assistant",
					content: normalizeContent("Reviewed " + id),
					state: "final",
					created_at: 1000,
					finalized_at: 1000,
					reaction: "heart",
					reaction_created_at: 1000,
				})
			files.write(chat)
			await saveSoulDefinition(coreSoul("Existing identity"), 0)
		})
	}
	const path = chatStore("schedule-broken").path("chat"),
		broken = "Damaged profile retains its original work"
	writeFileSync(path, broken)
	const error = vi.spyOn(console, "error").mockImplementation(() => undefined)
	await runScheduledSoulUpdates()
	expect(error).toHaveBeenCalledWith("[soul-update] schedule-broken:", expect.stringContaining("needs repair"))
	expect(readFileSync(path, "utf8")).toBe(broken)
	expect(
		chatStore("schedule-healthy")
			.messages("chat")
			.filter((message) => message.reaction_processed),
	).toHaveLength(100)
	expect(responses).toHaveLength(0)
})
