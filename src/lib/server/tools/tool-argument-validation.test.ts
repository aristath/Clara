import { describe, expect, it } from "vitest"
import { imageTools } from "./images"

function tool(tools: { name: string; execute: (args: Record<string, unknown>) => unknown }[], name: string) {
	const found = tools.find((entry) => entry.name === name)
	if (!found) throw new Error(`${name} tool missing`)
	return found
}

describe("tool argument validation", () => {
	it("rejects non-string image paths before reading files", async () => {
		await expect(tool(imageTools, "attach_image").execute({ path: { local: "/tmp/a.png" } })).rejects.toThrow()
	})
})
