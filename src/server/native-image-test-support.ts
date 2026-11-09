import { basename, join } from "node:path"
import { writeFileSync } from "node:fs"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import type { ToolJob } from "$lib/server/tools/jobs/model"
import type { ToolResult } from "$lib/server/tools/types"
import type { runNativeProcess } from "$lib/server/integrations/process-runtime"

export const controlledImagePixels = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
	"base64",
)

/** A frozen, inert pipeline makes accidental real provider execution impossible. */
export function imageRenderArgs(prompt = "Controlled image") {
	return {
		operation: "generate",
		prompt,
		model_id: "controlled-image",
		filename: "controlled.png",
		alt: "Controlled image",
		pipeline: {
			id: "controlled",
			render: "controlled-render.sh",
			sources: { "controlled-render.sh": "exit 71\n" },
		},
		settings: { model_id: "controlled-image" },
		parameters: { prompt },
	}
}

// Exact predecessor result for this fixed pipeline and successful display.
export function imageResult(id: string, displayError?: string): ToolResult {
	const warning = displayError
		? `\nThe media was saved successfully, but automatic phone display delivery failed: ${displayError}. Do not regenerate it to retry display delivery.`
		: ""
	return {
		ok: true,
		text: `Generated image. Clara attaches the saved image to the chat automatically; do not repeat the image as Markdown.\nImage URL: /api/assets/${id}\nAsset ID: ${id}\nImage job: ${id}${warning}`,
		attachments: [{ assetId: id, alt: "Controlled image" }],
		data: {
			asset_id: id,
			url: `/api/assets/${id}`,
			image_job_id: id,
			display: displayError ? { ok: false, error: displayError } : { ok: true },
		},
	}
}

/** Control only the process. Go still performs authorization, checkpoints,
 * result shaping, publication and delivery through the real canonical owners. */
export function controlledImageProcess(
	execute: (job: ToolJob, signal: AbortSignal) => Promise<ToolResult>,
	fallback: typeof runNativeProcess,
): typeof runNativeProcess {
	return async <T>(request: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
		const directory = String(request.cwd)
		if (!directory.includes("/image-renders/")) return fallback<T>(request, signal)
		if (!String((request.args as unknown[])?.[0]).endsWith("/controlled-render.sh"))
			throw new Error("Test attempted an uncontrolled image pipeline")
		const job = getToolJobStore().get(basename(directory))
		if (!job || !signal) throw new Error("Controlled process has no canonical image job")
		const result = await execute(job, signal)
		if (typeof result?.ok !== "boolean") throw new Error("Controlled image process has no outcome")
		let output: unknown
		if (result.ok) {
			const path = join(directory, "output.png")
			writeFileSync(path, controlledImagePixels)
			output = { path, mimeType: "image/png", job_id: job.id, parameters: { seed: 42 } }
		} else output = { error: result.text, outcomeUnknown: false }
		return {
			exitCode: result.ok ? 0 : 1,
			stdoutBytes: Buffer.from(JSON.stringify(output)).toString("base64"),
			stderrBytes: "",
			timedOut: false,
			cancelled: false,
			signal: null,
		} as T
	}
}
