import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { validateWorkflow } from "./validation"

const FILE = join(process.cwd(), "data", "workflows", "chat-memory-review.json")

describe("chat-memory-review workflow", () => {
	it("validates against the current workflow schema", () => {
		const raw = JSON.parse(readFileSync(FILE, "utf-8"))
		const workflow = validateWorkflow(raw)
		expect(workflow.id).toBe("chat-memory-review")
		expect(workflow.schedule).toBe("17 */3 * * *")
	})

	it("ships disabled so it cannot make scheduled LLM calls until explicitly enabled", () => {
		const raw = JSON.parse(readFileSync(FILE, "utf-8"))
		const workflow = validateWorkflow(raw)
		expect(workflow.enabled).toBe(false)
	})

	it("uses review cursors and the existing OpenMemory dedup workflow", () => {
		const text = readFileSync(FILE, "utf-8")
		expect(text).toContain("list_chat_memory_review_candidates")
		expect(text).toContain("OpenMemory Dedup Store")
		expect(text).toContain("mark_chat_memory_reviewed")
	})
})
