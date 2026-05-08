import { describe, expect, it } from "vitest"
import { browserTools } from "./browser"
import { imageTools } from "./images"
import { researchTools } from "./research"

function tool(tools: Array<{ name: string; execute: (args: Record<string, unknown>) => Promise<unknown> }>, name: string) {
	const found = tools.find((entry) => entry.name === name)
	if (!found) throw new Error(`${name} tool missing`)
	return found
}

describe("tool argument validation", () => {
	it("rejects non-string browser URLs", async () => {
		await expect(tool(browserTools, "browser_open").execute({ url: { href: "https://example.com" } })).rejects.toThrow(/url must be a string/)
	})

	it("rejects malformed research sources instead of dropping them", async () => {
		await expect(tool(researchTools, "save_research_note").execute({
			topic: "Example Company",
			summary: "A useful finding.",
			sources: [{ title: "Missing URL" }],
		})).rejects.toThrow(/sources\[0\]\.url/)
	})

	it("rejects non-string image paths before reading files", async () => {
		await expect(tool(imageTools, "attach_image").execute({ path: { local: "/tmp/a.png" } })).rejects.toThrow(/path must be a string/)
	})
})
