import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { activeModelTemplates, readModelTemplate, saveModelTemplate, templateFile } from "./model-templates"

const roots: string[] = []
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
it("keeps model copies separate, detects concurrent edits and picks up direct file changes", () => {
	const root = mkdtempSync(join(tmpdir(), "model-templates-"))
	roots.push(root)
	const first = readModelTemplate("org/qwen", root)
	expect(first.revision).toBe("missing")
	const saved = saveModelTemplate("org/qwen", "first", true, first.revision, root)
	saveModelTemplate("other", "different", true, "missing", root)
	expect(activeModelTemplates(root)).toEqual({ "org/qwen": "first", other: "different" })
	expect(() => saveModelTemplate("org/qwen", "stale", true, "missing", root)).toThrow("Template changed")
	writeFileSync(templateFile("org/qwen", root), "edited directly")
	expect(activeModelTemplates(root)["org/qwen"]).toBe("edited directly")
	expect(() => saveModelTemplate("org/qwen", "stale", true, saved.revision, root)).toThrow("Template changed")
	const fresh = readModelTemplate("org/qwen", root)
	const disabled = saveModelTemplate("org/qwen", fresh.template, false, fresh.revision, root)
	expect(disabled.template).toBe("edited directly")
	expect(activeModelTemplates(root)).toEqual({ other: "different" })
	saveModelTemplate("org/qwen", disabled.template, true, disabled.revision, root)
	expect(activeModelTemplates(root)["org/qwen"]).toBe("edited directly")
})
