import { saveAssetBuffer } from "../chat/assets"
import {
	browserClick,
	browserClose,
	browserObserve,
	browserOpen,
	browserPress,
	browserScreenshot,
	browserType,
	browserUploadFile,
	formatBrowserObservation,
	type BrowserTarget,
} from "../integrations/browser"
import { currentUserId } from "../core/users"
import { optionalBooleanArg, optionalStringArg, requiredStringArg, stringArg, type BuiltinTool } from "./types"

export const browserTools: BuiltinTool[] = [
	{
		name: "browser_open",
		definition: {
			type: "function",
			function: {
				name: "browser_open",
				description: "Open a URL in this profile's persistent Chromium browser and return the visible page state. Use for websites that need JavaScript, logins, forms, or browser-only tasks.",
				parameters: {
					type: "object",
					properties: {
						url: { type: "string", description: "Absolute URL to open, including http:// or https://." },
					},
					required: ["url"],
				},
			},
		},
		execute: async ({ url }) => {
			const targetUrl = requiredStringArg(url, "url").trim()
			if (!/^https?:\/\//i.test(targetUrl)) throw new Error("browser_open requires an absolute http(s) URL")
			return formatBrowserObservation(await browserOpen(currentUserId(), targetUrl))
		},
	},

	{
		name: "browser_observe",
		definition: {
			type: "function",
			function: {
				name: "browser_observe",
				description: "Return the current browser page URL, title, visible text, and numbered interactive elements. Use before clicking, typing, uploading, or when page state changed.",
				parameters: {
					type: "object",
					properties: {},
				},
			},
		},
		execute: async () => formatBrowserObservation(await browserObserve(currentUserId())),
	},

	{
		name: "browser_click",
		definition: {
			type: "function",
			function: {
				name: "browser_click",
				description: "Click an element in the current browser page. Prefer a ref from browser_observe; selector and text matching are fallbacks.",
				parameters: {
					type: "object",
					properties: browserTargetSchema(),
				},
			},
		},
		execute: async (args) => formatBrowserObservation(await browserClick(currentUserId(), browserTargetFromArgs(args))),
	},

	{
		name: "browser_type",
		definition: {
			type: "function",
			function: {
				name: "browser_type",
				description: "Type text into an input, textarea, or contenteditable element in the current browser page. Prefer a ref from browser_observe.",
				parameters: {
					type: "object",
					properties: {
						...browserTargetSchema(),
						value: { type: "string", description: "Text to put into the target element." },
						clear: { type: "boolean", description: "Clear the existing value first. Defaults to true." },
					},
					required: ["value"],
				},
			},
		},
		execute: async (args) => {
			const text = stringArg(args.value, "value")
			return formatBrowserObservation(await browserType(currentUserId(), browserTargetFromArgs(args), text, optionalBooleanArg(args.clear, "clear") !== false))
		},
	},

	{
		name: "browser_press",
		definition: {
			type: "function",
			function: {
				name: "browser_press",
				description: "Press a keyboard key in the current browser page, such as Enter, Escape, Tab, Backspace, ArrowDown, or a single letter.",
				parameters: {
					type: "object",
					properties: {
						key: { type: "string", description: "Key to press. Defaults to Enter." },
					},
				},
			},
		},
		execute: async ({ key }) => formatBrowserObservation(await browserPress(currentUserId(), optionalStringArg(key, "key") || "Enter")),
	},

	{
		name: "browser_upload_file",
		definition: {
			type: "function",
			function: {
				name: "browser_upload_file",
				description: "Attach a local file to a file input in the current browser page. Prefer a ref from browser_observe that points to an input type=file.",
				parameters: {
					type: "object",
					properties: {
						...browserTargetSchema(),
						path: { type: "string", description: "Local path to upload. Supports ~/ (home) and @/ (workspace)." },
					},
					required: ["path"],
				},
			},
		},
		execute: async (args) => {
			const path = requiredStringArg(args.path, "path").trim()
			return formatBrowserObservation(await browserUploadFile(currentUserId(), browserTargetFromArgs(args), path))
		},
	},

	{
		name: "browser_screenshot",
		definition: {
			type: "function",
			function: {
				name: "browser_screenshot",
				description: "Capture the current browser viewport as an image and attach it to the chat.",
				parameters: {
					type: "object",
					properties: {},
				},
			},
		},
		execute: async () => {
			const screenshot = await browserScreenshot(currentUserId())
			const asset = await saveAssetBuffer(screenshot.buffer, { filename: screenshot.filename, mimeType: "image/png", source: "tool" })
			return `Captured browser screenshot. Use this markdown in your response to display it:\n\n![Browser screenshot](${asset.url})\n\nAsset ID: ${asset.id}`
		},
	},

	{
		name: "browser_close",
		definition: {
			type: "function",
			function: {
				name: "browser_close",
				description: "Close this profile's persistent browser session. Use when a browser task is complete or the page is stuck.",
				parameters: {
					type: "object",
					properties: {},
				},
			},
		},
		execute: async () => {
			await browserClose(currentUserId())
			return "Closed browser session."
		},
	},
]

function browserTargetSchema(): Record<string, unknown> {
	return {
		ref: { type: "string", description: "Numbered element ref from browser_observe." },
		selector: { type: "string", description: "CSS selector fallback, used when no ref is available." },
		text: { type: "string", description: "Visible element text fallback, used when no ref or selector is available." },
	}
}

function browserTargetFromArgs(args: Record<string, unknown>): BrowserTarget {
	const target: BrowserTarget = {}
	const ref = optionalStringArg(args.ref, "ref")?.trim()
	const selector = optionalStringArg(args.selector, "selector")?.trim()
	const text = optionalStringArg(args.text, "text")?.trim()
	if (ref) target.ref = ref
	if (selector) target.selector = selector
	if (text) target.text = text
	if (!target.ref && !target.selector && !target.text) {
		throw new Error("Browser action requires one of ref, selector, or text. Call browser_observe first when unsure.")
	}
	return target
}
