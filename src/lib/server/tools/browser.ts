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
import { llmString } from "../llm/strings"
import { optionalBooleanArg, optionalStringArg, requiredStringArg, stringArg, type BuiltinTool } from "./types"

export const browserTools: BuiltinTool[] = [
	{
		name: "browser_open",
		definition: {
			type: "function",
			function: {
				name: "browser_open",
				description: "",
				parameters: {
					type: "object",
					properties: {
						url: { type: "string", description: "" },
					},
					required: ["url"],
				},
			},
		},
		execute: async ({ url }) => {
			const targetUrl = requiredStringArg(url, "url").trim()
			if (!/^https?:\/\//i.test(targetUrl)) throw new Error(llmString("tool_errors.browser.open_absolute_url"))
			return formatBrowserObservation(await browserOpen(currentUserId(), targetUrl))
		},
	},

	{
		name: "browser_observe",
		definition: {
			type: "function",
			function: {
				name: "browser_observe",
				description: "",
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
				description: "",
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
				description: "",
				parameters: {
					type: "object",
					properties: {
						...browserTargetSchema(),
						value: { type: "string", description: "" },
						clear: { type: "boolean", description: "" },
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
				description: "",
				parameters: {
					type: "object",
					properties: {
						key: { type: "string", description: "" },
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
				description: "",
				parameters: {
					type: "object",
					properties: {
						...browserTargetSchema(),
						path: { type: "string", description: "" },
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
				description: "",
				parameters: {
					type: "object",
					properties: {},
				},
			},
		},
		execute: async () => {
			const screenshot = await browserScreenshot(currentUserId())
			const asset = await saveAssetBuffer(screenshot.buffer, { filename: screenshot.filename, mimeType: "image/png", source: "tool" })
			return llmString("tool_results.browser.screenshot", {
				alt: llmString("tool_results.browser.screenshot_alt"),
				url: asset.url,
				asset_id: asset.id,
			})
		},
	},

	{
		name: "browser_close",
		definition: {
			type: "function",
			function: {
				name: "browser_close",
				description: "",
				parameters: {
					type: "object",
					properties: {},
				},
			},
		},
		execute: async () => {
			await browserClose(currentUserId())
			return llmString("tool_results.browser.close")
		},
	},
]

function browserTargetSchema(): Record<string, unknown> {
	return {
		ref: { type: "string", description: "" },
		selector: { type: "string", description: "" },
		text: { type: "string", description: "" },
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
		throw new Error(llmString("tool_errors.browser.target_required"))
	}
	return target
}
