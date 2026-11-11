import { beforeAll, expect, it } from "vitest"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { coreSoul, type Settings } from "@clara/shared"
import { CLARA_DIR } from "../core/paths"
import { chatStore } from "./file-store"
import { fixtureSession } from "./file-test-support"
import { prepareSystemContext } from "./system-context"
import { saveIdentity, saveSoulDefinition } from "../core/identity-test-support"
import { presenceStore } from "../presence/store"
import { getTodoHandle } from "../todos/store"
import { getEventHandle } from "../events/store"
import { enableTestCoreEffects } from "../../../server/test-core-owner"

beforeAll(async () => {
	await enableTestCoreEffects(CLARA_DIR)
	await saveSoulDefinition(coreSoul("SOUL_MARKER"), 0)
	await saveIdentity("user", "USER_MARKER", 0)
	presenceStore().write("ROOM_MARKER", "fixture")
	await getTodoHandle().createItem({ title: "TODO_MARKER", dueAt: new Date(Date.now() + 3600000).toISOString() })
	await getEventHandle().createItem({ title: "EVENT_MARKER", at: new Date(Date.now() + 3600000).toISOString() })
	writeFileSync(join(CLARA_DIR, "INNER_THOUGHT.md"), "INNER_MARKER")
})
const settings: Settings = {
	defaultModel: "model",
	llmBaseUrl: "http://unused.invalid/v1",
	llmApiKey: "local",
	workspace: "/tmp",
	mcpServers: [],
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
		const header = frame.render()
		const runtime = frame.runtime!()
		const note = frame.conversationNote!()
		const text = header + "\n" + note + "\n" + runtime
		expect(text).not.toContain("Today's date and time is")
		expect(frame.snapshot.values?.SOUL).toBe("SOUL_MARKER")
		for (const marker of [
			"SOUL_MARKER",
			"ROOM_MARKER",
			"EVENT_MARKER",
			"TODO_MARKER",
			mode === "chat"
				? "Use available tools according to their schemas"
				: "Use only the native tools available in this session.",
			"OWN_NOTE_MARKER",
			"AGENT_MARKER",
			"SKILL_MARKER",
			`session_id=${mode}`,
			"Tool discovery entry points",
		])
			expect(text).toContain(marker)
		for (const marker of ["ROOM_MARKER", "EVENT_MARKER", "TODO_MARKER", "OWN_NOTE_MARKER"]) {
			expect(header).not.toContain(marker)
			expect(marker === "OWN_NOTE_MARKER" ? note : runtime).toContain(marker)
		}
		expect(text).not.toContain("TAXONOMY_MARKER")
		expect(text).toContain("Songya holds lasting memories across conversations")
		expect(text.includes("INNER_MARKER")).toBe(mode === "subconscious")
		expect(text.includes("USER_MARKER")).toBe(mode === "chat")
		if (mode !== "chat") {
			expect(text.indexOf("# My private thinking")).toBeLessThan(text.indexOf("SOUL_MARKER"))
			expect(text).not.toContain("Continue the latest task")
			expect(text).not.toContain("Maintain it with conversation_memory_write")
			expect(text).not.toContain("Use the separate scratchpad tools freely")
		}
		expect(frame.template.path).toContain(
			mode === "chat"
				? "CONTEXT.md"
				: mode === "autonomy"
					? "CONTEXT_SUBCONSCIOUS_AUTONOMY.md"
					: "CONTEXT_SUBCONSCIOUS.md",
		)
	},
)

it.each([
	["inner_thought", "subconscious"],
	["inner_autonomy", "autonomy"],
] as const)("keeps %s workers in private context without parent lifecycle instructions", async (profile, _mode) => {
	const id = `worker-${profile}`
	fixtureSession(chatStore(), id)
	chatStore().update(id, (chat) => {
		chat.metadata.meta.system = { kind: "worker", ownerUserId: "clara", jobId: "branch", profile }
	})
	const frame = await prepareSystemContext({
		settings,
		workspace: "/tmp",
		sessionId: id,
		newThought: true,
		agent: { id: "test", name: "test", description: "", skills: [], systemPrompt: "BRANCH_AGENT" },
		forcedSkill: { id: "test", name: "test", description: "", content: "BRANCH_SKILL" },
		additionalSystemPrompt: "BRANCH_INSTRUCTIONS",
	})
	expect(frame.snapshot.values?.SOUL).toBe("SOUL_MARKER")
	const text = frame.render() + "\n" + frame.runtime!()
	for (const marker of ["SOUL_MARKER", "ROOM_MARKER", "BRANCH_AGENT", "BRANCH_SKILL", "BRANCH_INSTRUCTIONS"])
		expect(text).toContain(marker)
	for (const marker of ["USER_MARKER", "INNER_MARKER"]) expect(text).not.toContain(marker)
	expect(text).toContain("delegated branch")
	expect(frame.newThought).toContain("continuation of the same delegated branch")
	expect(frame.newThought).not.toContain("choose an available ending")
})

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
