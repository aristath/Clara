import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readImageDimensions, saveAssetBuffer } from "../chat/assets"
import { appRoot } from "../core/app-root"
import { llmString } from "../llm/strings"
import { formatExecResult, runExec, shellQuote } from "./shell"
import { optionalFiniteNumberArg, optionalStringArg, requiredStringArg, stringArgOr, type BuiltinTool } from "./types"

// SD3.5 img2img on CPU: cap the long edge so large phone photos stay tractable
// (~2.5 min at 768). sd.cpp downscales the init image to these dimensions.
const EDIT_MAX_EDGE = 768

function cappedEditDims(width: number | null, height: number | null): { width: number; height: number } {
	if (!width || !height || width <= 0 || height <= 0) return { width: 768, height: 768 }
	const scale = Math.min(1, EDIT_MAX_EDGE / Math.max(width, height))
	const round64 = (v: number) => Math.max(256, Math.round((v * scale) / 64) * 64)
	return { width: round64(width), height: round64(height) }
}

function mimeFromPath(path: string): string {
	return mimeFromFilename(path) ?? "image/png"
}

export const imageTools: BuiltinTool[] = [
	{
		name: "edit_image",
		definition: {
			type: "function",
			function: {
				name: "edit_image",
				description: "",
				parameters: {
					type: "object",
					properties: {
						input_path: {
							type: "string",
							description: "",
						},
						instruction: {
							type: "string",
							description: "",
						},
						strength: {
							type: "number",
							description: "",
						},
						filename: {
							type: "string",
							description: "",
						},
						alt: {
							type: "string",
							description: "",
						},
					},
					required: ["input_path", "instruction"],
				},
			},
		},
		execute: async ({ input_path, instruction, strength, filename, alt }) => {
			const sourcePath = requiredStringArg(input_path, "input_path")
			const instr = requiredStringArg(instruction, "instruction")
			const strengthArg = optionalFiniteNumberArg(strength, "strength")
			const workdir = await mkdtemp(join(tmpdir(), "assistant-image-edit-"))
			try {
				const sourceBuffer = await readFile(sourcePath)
				const source = readImageDimensions(sourceBuffer, mimeFromPath(sourcePath))
				const dims = cappedEditDims(source.width, source.height)
				const outputPath = join(workdir, "output.png")
				const script = join(appRoot(), "scripts", "imagegen.py")
				const parts = [
					`python3 ${shellQuote(script)} edit`,
					`--prompt ${shellQuote(instr)}`,
					`--init-image ${shellQuote(sourcePath)}`,
					`--output ${shellQuote(outputPath)}`,
					`--width ${dims.width}`,
					`--height ${dims.height}`,
				]
				if (strengthArg !== undefined) parts.push(`--strength ${strengthArg}`)
				const { stdout, stderr, exitCode } = await runExec(parts.join(" "), {
					timeout: 360_000,
				})
				if (exitCode !== 0) {
					return llmString("tool_results.image.edit_failed", {
						details: formatExecResult(stdout, stderr, exitCode),
					})
				}
				const buffer = await readFile(outputPath)
				const asset = await saveAssetBuffer(buffer, {
					filename: stringArgOr(filename, "filename", "edited.png"),
					mimeType: "image/png",
					source: "tool",
				})
				const label = stringArgOr(alt, "alt", asset.filename)
				return llmString("tool_results.image.edited", {
					alt: label,
					url: asset.url,
					asset_id: asset.id,
					warnings: "",
				})
			} finally {
				await rm(workdir, { recursive: true, force: true }).catch(() => {
					/* best-effort cleanup of the temp workdir */
				})
			}
		},
	},

	{
		name: "attach_image",
		definition: {
			type: "function",
			function: {
				name: "attach_image",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						data_url: { type: "string", description: "" },
						filename: { type: "string", description: "" },
						alt: { type: "string", description: "" },
					},
				},
			},
		},
		execute: async ({ path, data_url, filename, alt }) => {
			const sourcePath = optionalStringArg(path, "path")
			const sourceDataUrl = optionalStringArg(data_url, "data_url")
			const pathName = sourcePath?.split("/").pop()
			let fallbackName = "image"
			if (pathName) fallbackName = pathName
			const sourceName = stringArgOr(filename, "filename", fallbackName)
			let buffer: Buffer
			let mimeType = mimeFromFilename(sourceName) ?? "image/png"
			if (sourceDataUrl?.trim()) {
				const parsed = parseDataUrl(sourceDataUrl)
				buffer = parsed.buffer
				mimeType = parsed.mimeType
			} else if (sourcePath) {
				buffer = await readFile(sourcePath)
				mimeType = mimeFromFilename(sourcePath) ?? mimeType
			} else {
				throw new Error(llmString("tool_errors.image.attach_source_required"))
			}

			const asset = await saveAssetBuffer(buffer, { filename: sourceName, mimeType, source: "tool" })
			const label = stringArgOr(alt, "alt", asset.filename)
			return llmString("tool_results.image.attached", {
				alt: label,
				url: asset.url,
				asset_id: asset.id,
			})
		},
	},
]

function parseDataUrl(value: string): { mimeType: string; buffer: Buffer } {
	const match = /^data:([^;,]+);base64,(.+)$/s.exec(value)
	if (!match) throw new Error(llmString("tool_errors.image.data_url_base64"))
	return {
		mimeType: match[1],
		buffer: Buffer.from(match[2], "base64"),
	}
}

function mimeFromFilename(filename: string): string | null {
	const lower = filename.toLowerCase()
	if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg"
	if (lower.endsWith(".png")) return "image/png"
	if (lower.endsWith(".gif")) return "image/gif"
	if (lower.endsWith(".webp")) return "image/webp"
	if (lower.endsWith(".svg")) return "image/svg+xml"
	return null
}
