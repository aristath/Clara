import { llmString } from "../llm/strings"
import { requiredStringArg, type BuiltinTool } from "./types"

const DEFAULT_SURFACE_URL = "http://127.0.0.1:2749/display"

export const surfaceTools: BuiltinTool[] = [
	{
		name: "display_surface",
		definition: {
			type: "function",
			function: {
				name: "display_surface",
				description: "",
				parameters: {
					type: "object",
					properties: {
						html: { type: "string", description: "" },
					},
					required: ["html"],
				},
			},
		},
		execute: async ({ html }) => {
			const content = requiredStringArg(html, "html")
			const payload = await displaySurface(content)

			return {
				ok: true,
				text: llmString("tool_results.surface.displayed"),
				data: payload,
			}
		},
	},
]

export async function displaySurface(html: string): Promise<Record<string, unknown>> {
	const response = await fetch(surfaceUrl(), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ body: html }),
	})
	if (!response.ok) {
		const detail = await response.text()
		throw new Error(`HTTP ${response.status}: ${detail}`)
	}
	return await response.json() as Record<string, unknown>
}

function surfaceUrl(): string {
	return process.env.CLARA_SURFACE_URL || DEFAULT_SURFACE_URL
}
