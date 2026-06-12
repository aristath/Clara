import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { saveAssetBuffer } from "../chat/assets"
import { llmString } from "../llm/strings"
import { formatExecResult, runExec, shellQuote } from "./shell"
import { optionalStringArg, requiredStringArg, stringArgOr, type BuiltinTool } from "./types"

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
						python: {
							type: "string",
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
					required: ["input_path", "python"],
				},
			},
		},
		execute: async ({ input_path, python, filename, alt }) => {
			const workdir = await mkdtemp(join(tmpdir(), "assistant-image-edit-"))
			try {
				const outputPath = join(workdir, "output.png")
				const scriptPath = join(workdir, "edit.py")
				const script = buildImageEditScript(
					requiredStringArg(input_path, "input_path"),
					outputPath,
					requiredStringArg(python, "python"),
				)
				await writeFile(scriptPath, script, "utf-8")
				const { stdout, stderr, exitCode } = await runExec(`python3 ${shellQuote(scriptPath)}`, {
					timeout: 60_000,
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
				const warnings = stderr.trim()
					? llmString("tool_results.image.warnings", { warnings: stderr.trim() })
					: ""
				return llmString("tool_results.image.edited", {
					alt: label,
					url: asset.url,
					asset_id: asset.id,
					warnings,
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

function buildImageEditScript(inputPath: string, outputPath: string, userCode: string): string {
	return `
from pathlib import Path
import colorsys
import math
from PIL import Image, ImageOps, ImageEnhance, ImageFilter, ImageDraw, ImageChops, ImageColor, ImageStat

input_path = ${JSON.stringify(inputPath)}
output_path = ${JSON.stringify(outputPath)}
image = Image.open(input_path).convert("RGBA")
result = None

${userCode}

if not Path(output_path).exists():
    if result is not None:
        result.save(output_path)
    elif image is not None:
        image.save(output_path)

if not Path(output_path).exists():
    raise RuntimeError("edit_image code must save an image to output_path or assign a PIL Image to result/image")
`.trimStart()
}
