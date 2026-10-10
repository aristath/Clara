// @vitest-environment jsdom
import { act } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	defaultToolPermissions,
	type MCPServerConfig,
	type ToolCatalogItem,
	type ToolPermissionsSettings,
} from "@clara/shared"
import { renderUi, type RenderResult } from "@/test/render"
import { ToolAdministration } from "./SettingsView"

const searchServer: MCPServerConfig = {
	name: "searxng",
	title: "Search",
	description: "Search the web",
	transport: "http",
	url: "http://search.local/tools",
}

describe("ToolAdministration", () => {
	let view: RenderResult | null = null

	afterEach(() => {
		view?.unmount()
		view = null
		document.querySelectorAll(".mantine-Modal-root").forEach((node) => node.remove())
	})

	it("marks built-in and MCP tools common independently of their Chat permission", async () => {
		const onPermissionsChange = vi.fn<(permissions: ToolPermissionsSettings) => void>()
		const tools: ToolCatalogItem[] = [
			{ name: "event_query", description: "Find calendar events", category: "Events", source: "builtin" },
			{
				name: "mcp__searxng__web_search",
				description: "Search the web",
				category: "MCP",
				source: "mcp",
				serverName: "searxng",
			},
		]
		const permissions = defaultToolPermissions()
		permissions.profiles.chat!.common = ["event_query"]
		view = await renderUi(toolAdministration({ servers: [searchServer], tools, permissions, onPermissionsChange }))
		click(buttonContaining(view.container, "Events"))
		expect(view.container.querySelector<HTMLInputElement>('input[aria-label="Common event_query"]')?.checked).toBe(
			true,
		)
		click(view.container.querySelector('input[aria-label="Common event_query"]'))
		expect(onPermissionsChange.mock.lastCall?.[0].profiles.chat?.common).toEqual([])
		click(view.container.querySelector('input[aria-label="Chat event_query"]'))
		expect(onPermissionsChange.mock.lastCall?.[0].profiles.chat).toMatchObject({
			common: ["event_query"],
			tools: { event_query: "deny" },
		})
		click(buttonContaining(view.container, "Search"))
		click(view.container.querySelector('input[aria-label="Common mcp__searxng__web_search"]'))
		expect(onPermissionsChange.mock.lastCall?.[0].profiles.chat?.common).toEqual([
			"event_query",
			"mcp__searxng__web_search",
		])
	})

	it("disables Common for a tool denied in Chat without discarding its saved selection", async () => {
		const permissions = defaultToolPermissions()
		permissions.profiles.chat!.common = ["event_query"]
		permissions.profiles.chat!.tools.event_query = "deny"
		view = await renderUi(
			toolAdministration({
				servers: [],
				tools: [
					{ name: "event_query", description: "Find calendar events", category: "Events", source: "builtin" },
				],
				permissions,
			}),
		)
		click(buttonContaining(view.container, "Events"))
		const checkbox = view.container.querySelector<HTMLInputElement>('input[aria-label="Common event_query"]')!
		expect(checkbox.disabled).toBe(true)
		expect(checkbox.checked).toBe(true)
	})

	it("keeps the add form hidden until the add button opens its modal", async () => {
		view = await renderUi(toolAdministration({ servers: [] }))

		expect(document.querySelector('[role="dialog"]')).toBeNull()
		expect(view.container.textContent).toContain("No MCP servers configured")

		click(view.container.querySelector('button[aria-label="Add MCP server"]'))
		await flush()

		const dialog = document.querySelector('[role="dialog"]')
		expect(dialog?.textContent).toContain("Add MCP server")
		expect(inputLabelled(dialog, "Name")).toBeTruthy()
		expect(inputLabelled(dialog, "Command")).toBeTruthy()

		click(buttonWithText(dialog, "Cancel"))
		await flush(250)
		expect(document.querySelector('[role="dialog"]')).toBeNull()
	})

	it("opens the same modal with all existing values when editing", async () => {
		view = await renderUi(toolAdministration({ servers: [searchServer] }))

		click(view.container.querySelector('button[aria-label="Edit server"]'))
		await flush()

		const dialog = document.querySelector('[role="dialog"]')
		expect(dialog?.textContent).toContain("Edit MCP server")
		expect(inputLabelled(dialog, "Name")?.value).toBe("searxng")
		expect(inputLabelled(dialog, "Title")?.value).toBe("Search")
		expect(textareaLabelled(dialog, "Description")?.value).toBe("Search the web")
		expect(inputLabelled(dialog, "URL")?.value).toBe("http://search.local/tools")
		expect(buttonWithText(dialog, "Save changes")).toBeTruthy()
	})

	it("adds the modal values to the settings draft", async () => {
		const onChange = vi.fn<(servers: MCPServerConfig[]) => void>()
		view = await renderUi(toolAdministration({ servers: [searchServer], onServersChange: onChange }))

		click(view.container.querySelector('button[aria-label="Add MCP server"]'))
		await flush()
		const dialog = document.querySelector('[role="dialog"]')
		setInputValue(inputLabelled(dialog, "Name"), "files")
		setInputValue(inputLabelled(dialog, "Title"), "Files")
		setInputValue(inputLabelled(dialog, "Command"), "files-mcp")

		click(buttonWithText(dialog, "Add server"))

		expect(onChange).toHaveBeenCalledWith([
			searchServer,
			expect.objectContaining({ name: "files", title: "Files", transport: "stdio", command: "files-mcp" }),
		])
	})

	it("nests MCP and built-in tools under collapsed parent rows", async () => {
		const onPermissionsChange = vi.fn<(permissions: ToolPermissionsSettings) => void>()
		const tools: ToolCatalogItem[] = [
			{
				name: "mcp__searxng__web_search",
				description: "Search the public web",
				category: "MCP",
				source: "mcp",
				serverName: "searxng",
			},
			{
				name: "event_query",
				description: "Find calendar events",
				category: "Events",
				source: "builtin",
			},
		]
		view = await renderUi(toolAdministration({ servers: [searchServer], tools, onPermissionsChange }))

		expect(view.container.textContent).toContain("Search")
		expect(view.container.textContent).toContain("Events")
		expect(view.container.textContent).not.toContain("web_search")
		expect(view.container.textContent).not.toContain("event_query")

		click(buttonContaining(view.container, "Search"))
		expect(view.container.textContent).toContain("web_search")
		expect(view.container.textContent).toContain("Search the public web")
		expect(view.container.querySelector('input[aria-label="Chat mcp__searxng__web_search"]')).toBeTruthy()
		expect(view.container.textContent).not.toContain("event_query")

		click(view.container.querySelector('input[aria-label="Chat mcp__searxng__web_search"]'))
		expect(onPermissionsChange).toHaveBeenCalledOnce()
		expect(onPermissionsChange.mock.calls[0]?.[0].profiles.chat?.tools.mcp__searxng__web_search).toBe("deny")
	})
})

function toolAdministration({
	servers,
	onServersChange = vi.fn(),
	tools = [],
	onPermissionsChange = vi.fn(),
	permissions = defaultToolPermissions(),
}: {
	servers: MCPServerConfig[]
	onServersChange?: (servers: MCPServerConfig[]) => void
	tools?: ToolCatalogItem[]
	onPermissionsChange?: (permissions: ToolPermissionsSettings) => void
	permissions?: ToolPermissionsSettings
}) {
	return (
		<ToolAdministration
			servers={servers}
			onServersChange={onServersChange}
			permissions={permissions}
			onPermissionsChange={onPermissionsChange}
			tools={tools}
			error=""
			loading={false}
			guardEnabled
			guardPreTurnPhrases=""
			guardPostTurnPhrases=""
			onGuardEnabledChange={vi.fn()}
			onGuardPreTurnPhrasesChange={vi.fn()}
			onGuardPostTurnPhrasesChange={vi.fn()}
		/>
	)
}

function click(element: Element | null | undefined) {
	void act(() => element?.dispatchEvent(new MouseEvent("click", { bubbles: true })))
}

function setInputValue(input: HTMLInputElement | undefined, value: string) {
	// React tracks input values through a hidden setter. Use the native setter so
	// the synthetic input event carries the changed value through React.
	// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter, applied immediately below
	const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set
	act(() => {
		nativeSetter?.call(input, value)
		input?.dispatchEvent(new Event("input", { bubbles: true }))
	})
}

async function flush(delay = 30) {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, delay))
	})
}

function inputLabelled(root: Element | null, label: string): HTMLInputElement | undefined {
	const input = controlLabelled(root, label)
	return input instanceof HTMLInputElement ? input : undefined
}

function textareaLabelled(root: Element | null, label: string): HTMLTextAreaElement | undefined {
	const textarea = controlLabelled(root, label)
	return textarea instanceof HTMLTextAreaElement ? textarea : undefined
}

function controlLabelled(root: Element | null, text: string): HTMLElement | null {
	const label = [...(root?.querySelectorAll<HTMLLabelElement>("label") ?? [])].find(
		(item) => item.textContent?.trim() === text,
	)
	return label?.htmlFor ? document.getElementById(label.htmlFor) : null
}

function buttonWithText(root: Element | null, text: string): HTMLButtonElement | undefined {
	return [...(root?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
		(button) => button.textContent?.trim() === text,
	)
}

function buttonContaining(root: Element | null, text: string): HTMLButtonElement | undefined {
	return [...(root?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((button) =>
		button.textContent?.includes(text),
	)
}
