import { mkdir, rename, writeFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { runCommand } from "./shell-exec"
import { shellQuote } from "../tools/shell"
import { appRoot } from "../core/app-root"
import { currentUserId } from "../core/users"
import runtime from "../core/runtime-config.ts"

export interface ImagePipeline {
	id: string
	render: string
	prepare: string
	config: string
	sources: Record<string, string>
}
export interface ImagePipelineResult {
	path: string
	mimeType: string
	parameters?: Record<string, unknown>
	job_id?: string
}
export class ImageOutcomeUnknownError extends Error {}

/** Execute the frozen playbook implementation; its receipt survives a lost shell result. */
export async function generateImage(
	input: { pipeline: ImagePipeline; settings: Record<string, unknown> },
	options: { directory: string; signal: AbortSignal },
): Promise<ImagePipelineResult> {
	const { pipeline } = input
	const directory = options.directory
	await mkdir(directory, { recursive: true })
	for (const [name, source] of Object.entries(pipeline.sources)) {
		if (basename(name) !== name || name === "." || name === "..") throw new Error("Invalid pipeline filename")
		const file = join(directory, name)
		await writeFile(file + ".tmp", source)
		await rename(file + ".tmp", file)
	}
	if (!Object.hasOwn(pipeline.sources, pipeline.render)) throw new Error("Frozen image pipeline script is missing")
	const request = join(directory, "request.json")
	await writeFile(request + ".tmp", JSON.stringify(input.settings))
	await rename(request + ".tmp", request)
	const script = join(directory, pipeline.render)
	const interpreter = script.endsWith(".py") ? "python3" : script.endsWith(".sh") ? "sh" : process.execPath
	const execution = await runCommand(`${shellQuote(interpreter)} ${shellQuote(script)}`, {
		cwd: directory,
		timeoutMs: runtime.media.imageTimeoutMs,
		signal: options.signal,
		env: { IMAGE_REQUEST_FILE: request, CLARA_APP_ROOT: appRoot(), CLARA_USER_ID: currentUserId() },
	})
	if (execution.exitCode !== 0) {
		let failure: { error?: unknown; outcomeUnknown?: unknown } = {}
		try {
			const parsed = JSON.parse(execution.stdout) as unknown
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) failure = parsed
		} catch {
			/* An interrupted script may have no structured outcome. */
		}
		const message =
			typeof failure.error === "string"
				? failure.error
				: execution.stderr ||
					"Image script interrupted; retained execution must be recovered before resubmission"
		if (failure.outcomeUnknown === false) throw new Error(message)
		throw new ImageOutcomeUnknownError(message)
	}
	let result: ImagePipelineResult
	try {
		result = JSON.parse(execution.stdout) as ImagePipelineResult
	} catch {
		throw new ImageOutcomeUnknownError(
			"Image script returned an unreadable receipt; repair the retained execution before retrying",
		)
	}
	if (
		!result ||
		typeof result.path !== "string" ||
		!result.path ||
		typeof result.mimeType !== "string" ||
		!result.mimeType.toLowerCase().startsWith("image/")
	)
		throw new ImageOutcomeUnknownError(
			"Image script returned no image result; inspect the retained execution before retrying",
		)
	return { ...result, path: resolve(directory, result.path), mimeType: result.mimeType.toLowerCase() }
}
