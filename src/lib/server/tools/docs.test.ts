import * as appRootModule from "../core/app-root"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { documentationTools } from "./docs"

let root: string
const list = documentationTools.find((tool) => tool.name === "list_docs")!
const read = documentationTools.find((tool) => tool.name === "read_doc")!

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-docs-"))
	vi.spyOn(appRootModule, "appRoot").mockReturnValue(root)
	mkdirSync(join(root, "docs", "history"), { recursive: true })
	writeFileSync(join(root, "docs", "README.md"), "# Documentation\n\nStart here.\n")
	writeFileSync(join(root, "docs", "history", "README.md"), "# History\n")
	writeFileSync(join(root, "docs", "ignored.txt"), "Not a document")
	writeFileSync(join(root, "outside.md"), "Outside documentation")
	symlinkSync(join(root, "outside.md"), join(root, "docs", "alias.md"))
	symlinkSync(root, join(root, "docs", "alias-directory"))
})

afterEach(() => {
	vi.restoreAllMocks()
	rmSync(root, { recursive: true, force: true })
})

it("lists documentation paths including nested guides and returns their Markdown unchanged", async () => {
	expect(await list.execute({})).toBe("README.md\nhistory/README.md")
	expect(await read.execute({ path: "history/README.md" })).toBe("# History\n")
	expect(await read.execute({ path: "README.md" })).toBe("# Documentation\n\nStart here.\n")
})

it("limits reads to listed documentation, rejecting missing files, other files, traversal and symlinks", async () => {
	for (const path of [
		"missing.md",
		"ignored.txt",
		"../outside.md",
		join(root, "outside.md"),
		"alias.md",
		"alias-directory/outside.md",
	])
		await expect(read.execute({ path })).rejects.toThrow("Use list_docs")
})
