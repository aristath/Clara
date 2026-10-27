// @vitest-environment jsdom
import { act } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	defaultToolIntentGuard,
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

	it("keeps tool permissions editable without obsolete preload controls", async () => {
		const onPermissionsChange = vi.fn<(permissions: ToolPermissionsSettings) => void>()
		view = await renderUi(
			toolAdministration({
				servers: [],
				tools: [{ name: "event_query", description: "Find events", category: "Events", source: "builtin" }],
				onPermissionsChange,
			}),
		)
		click(buttonContaining(view.container, "Events"))
		expect(view.container.querySelector('input[aria-label="Common event_query"]')).toBeNull()
		expect(view.container.textContent).toContain("Tool intent guard")
		click(view.container.querySelector('input[aria-label="Chat event_query"]'))
		expect(onPermissionsChange.mock.lastCall?.[0].profiles.chat?.tools.event_query).toBe("deny")
	})
	it("edits the inner element blacklist independently and preserves it when changing tool permissions", async () => {
		const permissions = defaultToolPermissions()
		permissions.profiles.inner_autonomy!.shortcodes!.image = "deny"
		const onPermissionsChange = vi.fn<(permissions: ToolPermissionsSettings) => void>()
		view = await renderUi(
			toolAdministration({
				servers: [],
				permissions,
				onPermissionsChange,
				tools: [{ name: "read_file", description: "Read", category: "Files", source: "builtin" }],
				shortcodes: [{ name: "image", description: "Make an image" }],
			}),
		)
		const element = view.container.querySelector<HTMLInputElement>(
			'input[aria-label="Self-directed time element image"]',
		)!
		expect(element.checked).toBe(false)
		click(element)
		expect(onPermissionsChange.mock.lastCall?.[0].profiles.inner_autonomy?.shortcodes?.image).toBe("allow")
		expect(onPermissionsChange.mock.lastCall?.[0].profiles.inner_autonomy?.tools.run_shell).toBe("deny")
		click(buttonContaining(view.container, "Files"))
		click(view.container.querySelector('input[aria-label="Self-directed time read_file"]'))
		expect(onPermissionsChange.mock.lastCall?.[0].profiles.inner_autonomy?.shortcodes?.image).toBe("deny")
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
	shortcodes = [],
	onPermissionsChange = vi.fn(),
	permissions = defaultToolPermissions(),
	onGuardPreTurnNoticeChange = vi.fn(),
	onGuardPostTurnNoticeChange = vi.fn(),
}: {
	servers: MCPServerConfig[]
	onServersChange?: (servers: MCPServerConfig[]) => void
	shortcodes?: { name: string; description: string }[]
	tools?: ToolCatalogItem[]
	onPermissionsChange?: (permissions: ToolPermissionsSettings) => void
	permissions?: ToolPermissionsSettings
	onGuardPreTurnNoticeChange?: (notice: string) => void
	onGuardPostTurnNoticeChange?: (notice: string) => void
}) {
	return (
		<ToolAdministration
			servers={servers}
			onServersChange={onServersChange}
			permissions={permissions}
			onPermissionsChange={onPermissionsChange}
			tools={tools}
			shortcodes={shortcodes}
			error=""
			loading={false}
			guardEnabled={true}
			guardPreTurnPhrases="read"
			guardPostTurnPhrases="I'll read"
			guardPreTurnNotice={defaultToolIntentGuard().preTurnNotice}
			guardPostTurnNotice={defaultToolIntentGuard().postTurnNotice}
			onGuardEnabledChange={vi.fn()}
			onGuardPreTurnPhrasesChange={vi.fn()}
			onGuardPostTurnPhrasesChange={vi.fn()}
			onGuardPreTurnNoticeChange={onGuardPreTurnNoticeChange}
			onGuardPostTurnNoticeChange={onGuardPostTurnNoticeChange}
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
