// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, expect, it, vi } from "vitest"
import type { SoundCatalog } from "@clara/shared"
import { renderUi, type RenderResult } from "@/test/render"
import { clara } from "../client"
import { SoundLibrarySettings } from "./SoundLibrarySettings"

let view: RenderResult | undefined
let client: QueryClient | undefined
afterEach(() => {
	view?.unmount()
	client?.clear()
	vi.restoreAllMocks()
})

function catalog(): SoundCatalog {
	return {
		revision: "fixture",
		recordings: ["chuckle", "chuckle", "gasp", "sigh", "breath", "laugh", "laugh-hard", "chuckle-extra"].map(
			(name, index) => ({
				id: String(index),
				file: `take-${index}.opus`,
				folder: "vocal",
				performer: "V1",
				name,
				description: "",
				enabled: index === 1 || index === 6,
			}),
		),
		presets: [
			{ name: "outer", description: "", sequence: "inner oneOf(gasp,sigh)", enabled: true },
			{ name: "inner", description: "", sequence: "chuckle breath pause-1s", enabled: false },
		],
	}
}

async function setup(data = catalog()) {
	vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(vi.fn())
	vi.spyOn(clara.audio, "sounds").mockResolvedValue(data)
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	client.setQueryData(["sound-library"], data)
	view = await renderUi(
		<QueryClientProvider client={client}>
			<SoundLibrarySettings onDirty={vi.fn()} active />
		</QueryClientProvider>,
	)
	return view.container
}

function labelled(container: HTMLElement, text: string) {
	const label = [...container.querySelectorAll("label")].find((item) => item.textContent === text)!
	return document.getElementById(label.htmlFor) as HTMLInputElement
}

function recordings(container: HTMLElement) {
	return [...container.querySelectorAll('.sound-list[aria-label="Recordings"] strong')].map(
		(item) => item.textContent,
	)
}

function click(container: HTMLElement, selector: string) {
	act(() => container.querySelector<HTMLButtonElement>(selector)!.click())
}

function selectTab(container: HTMLElement, name: string) {
	act(() => {
		;[...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
			.find((tab) => tab.textContent === name)!
			.click()
	})
}

function search(container: HTMLElement, value: string) {
	// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React input events
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
	act(() => {
		const input = labelled(container, "Search recordings")
		setter.call(input, value)
		input.dispatchEvent(new Event("input", { bubbles: true }))
	})
}

it("excludes all referenced takes and random alternatives, and combines unused with existing filters", async () => {
	const container = await setup()
	expect(recordings(container)).toHaveLength(8)
	act(() => labelled(container, "Only unused in presets").click())
	expect(recordings(container)).toEqual(["laugh", "laugh-hard", "chuckle-extra"])
	expect(container.textContent).toContain("3 of 8 recordings")
	act(() => labelled(container, "Only unavailable to Clara").click())
	expect(recordings(container)).toEqual(["laugh", "chuckle-extra"])
	search(container, "LAUGH")
	expect(recordings(container)).toEqual(["laugh"])
	search(container, "missing")
	expect(recordings(container)).toEqual([])
	expect(container.textContent).toContain("No recordings match these filters.")
	search(container, "")
	act(() => labelled(container, "Only unavailable to Clara").click())
	act(() => labelled(container, "Only unused in presets").click())
	expect(recordings(container)).toHaveLength(8)
})

it("updates unused recordings immediately when an unsaved nested preset loses a reference", async () => {
	const save = vi.spyOn(clara.audio, "saveSounds")
	const container = await setup()
	act(() => labelled(container, "Only unused in presets").click())
	expect(recordings(container)).not.toContain("breath")
	selectTab(container, "Presets")
	click(container, '[aria-label="Edit preset inner"]')
	click(container, '[aria-label="Remove breath at step 2"]')
	selectTab(container, "Recordings")
	expect(recordings(container)).toEqual(["breath", "laugh", "laugh-hard", "chuckle-extra"])
	expect(save).not.toHaveBeenCalled()
})

it("handles empty presets and retains valid references beside incomplete draft tokens", async () => {
	const data = catalog()
	data.presets = [
		{ name: "empty", description: "", sequence: "", enabled: false },
		{ name: "draft", description: "", sequence: "gasp pause-1s unfinished_", enabled: false },
	]
	const container = await setup(data)
	act(() => labelled(container, "Only unused in presets").click())
	expect(recordings(container)).toHaveLength(7)
	expect(recordings(container)).not.toContain("gasp")
})
