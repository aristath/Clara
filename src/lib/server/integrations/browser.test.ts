import { describe, expect, it } from "vitest"
import { formatBrowserObservation, type BrowserObservation } from "./browser"
import { getBuiltinToolDefinitions } from "../tools/registry"

describe("browser tools", () => {
	it("exposes CDP-backed browser controls to chat", () => {
		const names = getBuiltinToolDefinitions()
			.filter((tool) => tool.type === "function")
			.map((tool) => tool.function.name)

		expect(names).toContain("browser_open")
		expect(names).toContain("browser_observe")
		expect(names).toContain("browser_click")
		expect(names).toContain("browser_type")
		expect(names).toContain("browser_press")
		expect(names).toContain("browser_upload_file")
		expect(names).toContain("browser_screenshot")
		expect(names).toContain("browser_close")
	})

	it("formats observations with stable element refs", () => {
		const observation: BrowserObservation = {
			url: "https://example.test/form",
			title: "Example",
			text: "Visible page text",
			elements: [
				{ ref: "1", tag: "input", role: "text", label: "Search", type: "text" },
				{ ref: "2", tag: "button", role: "button", label: "Submit" },
			],
		}

		const formatted = formatBrowserObservation(observation)

		expect(formatted).toContain("URL: https://example.test/form")
		expect(formatted).toContain("[1] text \"Search\" type=text")
		expect(formatted).toContain("[2] button \"Submit\"")
		expect(formatted).toContain("Visible page text")
	})
})
