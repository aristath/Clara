import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { saveAssetBuffer } from "../chat/assets"
import { formatExecResult, runExec, shellQuote } from "./shell"
import { optionalStringArg, requiredStringArg, type BuiltinTool } from "./types"

export const imageTools: BuiltinTool[] = [
	{
		name: "edit_image",
		definition: {
			type: "function",
			function: {
				name: "edit_image",
				description: "Edit an image by running a Pillow Python snippet against a local input image and attaching the output to chat. Use this for general deterministic image edits such as recoloring, cropping, resizing, rotating, compositing, annotating, background cleanup, transparency changes, filters, and format conversion. For edits requiring new hallucinated content, explain the limitation or use another available generation backend.",
				parameters: {
					type: "object",
					properties: {
						input_path: {
							type: "string",
							description: "Local path to the source image. Use the local_path shown for attached images. Supports @/ and ~/ prefixes.",
						},
						python: {
							type: "string",
							description: "Python code to perform the edit. The tool predefines input_path, output_path, math, colorsys, Image, ImageOps, ImageEnhance, ImageFilter, ImageDraw, ImageChops, ImageColor, ImageStat, and image = Image.open(input_path).convert('RGBA'). Save to output_path, or assign a PIL Image to result/image.",
						},
						filename: {
							type: "string",
							description: "Optional filename for the edited output. Defaults to edited.png.",
						},
						alt: {
							type: "string",
							description: "Optional alt text or caption for the edited image.",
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
				const script = buildImageEditScript(requiredStringArg(input_path, "input_path"), outputPath, requiredStringArg(python, "python"))
				await writeFile(scriptPath, script, "utf-8")
				const { stdout, stderr, exitCode } = await runExec(`python3 ${shellQuote(scriptPath)}`, { timeout: 60_000 })
				if (exitCode !== 0) {
					return `edit_image failed.\n${formatExecResult(stdout, stderr, exitCode)}`
				}
				const buffer = await readFile(outputPath)
				const asset = await saveAssetBuffer(buffer, {
					filename: optionalStringArg(filename, "filename") || "edited.png",
					mimeType: "image/png",
					source: "tool",
				})
				const label = optionalStringArg(alt, "alt") || asset.filename
				const warnings = stderr.trim() ? `\n\nWarnings:\n${stderr.trim()}` : ""
				return `Edited image. Use this markdown in your response to display it:\n\n![${label}](${asset.url})\n\nAsset ID: ${asset.id}${warnings}`
			} finally {
				await rm(workdir, { recursive: true, force: true }).catch(() => {})
			}
		},
	},

	{
		name: "attach_image",
		definition: {
			type: "function",
			function: {
				name: "attach_image",
				description: "Attach an image to the chat from a local path or a data URL. Use this after creating or locating an image so it can be shown in the final answer.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Local path to an image file. Supports @/ and ~/ prefixes." },
						data_url: { type: "string", description: "Image data URL, such as data:image/png;base64,..." },
						filename: { type: "string", description: "Display filename for the image." },
						alt: { type: "string", description: "Short alt text or caption." },
					},
				},
			},
		},
		execute: async ({ path, data_url, filename, alt }) => {
			const sourcePath = optionalStringArg(path, "path")
			const sourceDataUrl = optionalStringArg(data_url, "data_url")
			const sourceName = optionalStringArg(filename, "filename") || (sourcePath ? sourcePath.split("/").pop() || "image" : "image")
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
				throw new Error("attach_image requires either path or data_url")
			}

			const asset = await saveAssetBuffer(buffer, { filename: sourceName, mimeType, source: "tool" })
			const label = optionalStringArg(alt, "alt") || asset.filename
			return `Attached image. Use this markdown in your response to display it:\n\n![${label}](${asset.url})\n\nAsset ID: ${asset.id}`
		},
	},
]

function parseDataUrl(value: string): { mimeType: string; buffer: Buffer } {
	const match = value.match(/^data:([^;,]+);base64,(.+)$/s)
	if (!match) throw new Error("data_url must be a base64 data URL")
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
