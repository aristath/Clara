import { expect, it, vi } from "vitest"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Settings } from "@clara/shared"
import { CLARA_DIR } from "../core/paths"
import { chatStore } from "./file-store"
import { fixtureSession } from "./file-test-support"
import { prepareSystemContext } from "./system-context"
import { loadIdentity } from "../core/identity"

vi.mock("../core/identity", () => ({ loadIdentity: vi.fn(() => ({ soul: "SOUL_MARKER", user: "USER_MARKER" })) }))
vi.mock("../presence/context", () => ({ roomContext: () => Promise.resolve("ROOM_MARKER") }))
vi.mock("../events/context", () => ({ formatEventContext: () => "EVENT_MARKER" }))
vi.mock("../todos/context", () => ({ todoContext: () => "TODO_MARKER" }))
vi.mock("../memory/vocabulary-context", () => ({ memoryVocabularyContext: () => Promise.resolve("TAXONOMY_MARKER") }))
vi.mock("../inner-voice/instructions", () => ({ loadInnerInstructions: () => "INNER_MARKER" }))
vi.mock("../autonomy/heartbeat", () => ({ loadHeartbeatInstructions: () => Promise.resolve("HEARTBEAT_MARKER") }))
vi.mock("../shortcodes/snapshot", () => ({
	loadShortcodeSnapshot: () => ({
		recipes: [],
		instructions: "INLINE_MARKER",
		errors: [],
		managementAvailable: false,
	}),
}))
const settings: Settings = {
	defaultModel: "model",
	llmBaseUrl: "http://unused.invalid/v1",
	llmApiKey: "local",
	workspace: "/tmp",
	mcpServers: [],
	memoryStore: { backend: "markdown" },
}

it.each(["chat", "subconscious", "autonomy"] as const)(
	"retains Clara's core context in the %s template with mode-specific guidance",
	async (mode) => {
		fixtureSession(chatStore(), mode)
		chatStore().update(mode, (chat) => {
			if (mode === "subconscious") chat.metadata.meta.system = { kind: "inner_thought", ownerUserId: "clara" }
			if (mode === "autonomy")
				chat.metadata.meta.system = { kind: "autonomy", autonomyKind: "generic", ownerUserId: "user-1" }
		})
		const frame = await prepareSystemContext({
			settings,
			workspace: "/tmp",
			sessionId: mode,
			workingMemory: "OWN_NOTE_MARKER",
			agent: { id: "test", name: "test", description: "", skills: [], systemPrompt: "AGENT_MARKER" },
			forcedSkill: { id: "test", name: "test", description: "", content: "SKILL_MARKER" },
		})
		const text = frame.render()
		expect(loadIdentity).toHaveBeenLastCalledWith(undefined, mode)
		for (const marker of [
			"SOUL_MARKER",
			"ROOM_MARKER",
			"EVENT_MARKER",
			"TODO_MARKER",
			"TAXONOMY_MARKER",
			"INLINE_MARKER",
			"OWN_NOTE_MARKER",
			"AGENT_MARKER",
			"SKILL_MARKER",
			`session_id=${mode}`,
			"Today's date and time is",
			"Tool discovery entry points",
		])
			expect(text).toContain(marker)
		expect(text.includes("INNER_MARKER")).toBe(mode === "subconscious")
		expect(text.includes("HEARTBEAT_MARKER")).toBe(mode === "autonomy")
		expect(text.includes("USER_MARKER")).toBe(mode === "chat")
		expect(frame.template.path).toContain(
			mode === "chat"
				? "CONTEXT.md"
				: mode === "autonomy"
					? "CONTEXT_SUBCONSCIOUS_AUTONOMY.md"
					: "CONTEXT_SUBCONSCIOUS.md",
		)
	},
)

it("refreshes one private override without changing foreground or self-directed context", async () => {
	const path = join(CLARA_DIR, "CONTEXT_SUBCONSCIOUS.md")
	mkdirSync(CLARA_DIR, { recursive: true })
	fixtureSession(chatStore(), "private-override")
	chatStore().update("private-override", (chat) => {
		chat.metadata.meta.system = { kind: "inner_thought", ownerUserId: "clara" }
	})
	try {
		writeFileSync(path, "Private {{SOUL}} {{INNER_THOUGHT}} {{CHAT_MESSAGES}}")
		const first = await prepareSystemContext({ settings, workspace: "/tmp", sessionId: "private-override" })
		writeFileSync(path, "Edited {{SOUL}} {{INNER_THOUGHT}} {{CHAT_MESSAGES}}")
		const next = await prepareSystemContext({ settings, workspace: "/tmp", sessionId: "private-override" })
		expect(first.render()).toBe("Private SOUL_MARKER INNER_MARKER")
		expect(next.render()).toBe("Edited SOUL_MARKER INNER_MARKER")
		expect((await prepareSystemContext({ settings, workspace: "/tmp" })).render()).not.toContain(
			"Edited SOUL_MARKER",
		)
	} finally {
		rmSync(path, { force: true })
	}
})
