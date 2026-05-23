import { describe, expect, it } from "vitest"
import { editorLanguageForPath, editorLanguageLabel } from "./code-editor-language"

describe("code editor language helpers", () => {
	it("maps common file extensions to editor languages", () => {
		expect(editorLanguageForPath("scratchpad/tasks/demo/state.json")).toBe("json")
		expect(editorLanguageForPath("events.jsonl")).toBe("json")
		expect(editorLanguageForPath("tasks/daily.md")).toBe("markdown")
		expect(editorLanguageForPath("scripts/run.sh")).toBe("shell")
		expect(editorLanguageForPath("src/routes/+page.svelte")).toBe("html")
		expect(editorLanguageForPath("src/lib/component.ts")).toBe("typescript")
		expect(editorLanguageForPath("config.toml")).toBe("toml")
		expect(editorLanguageForPath("notes.txt")).toBe("plaintext")
	})

	it("maps special filenames and readable labels", () => {
		expect(editorLanguageForPath("Dockerfile")).toBe("dockerfile")
		expect(editorLanguageForPath("Makefile")).toBe("plaintext")
		expect(editorLanguageLabel("json")).toBe("JSON")
		expect(editorLanguageLabel("typescript")).toBe("TypeScript")
		expect(editorLanguageLabel("unknown-language")).toBe("Unknown-Language")
	})
})
