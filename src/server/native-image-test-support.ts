import type { ToolResult } from "$lib/server/tools/types"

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

/** A real frozen pipeline, optionally held at a file gate. Its marker proves
 * provider execution count across native ownership and publication recovery. */
export function nativeImageRenderArgs(marker: string, gate?: string, failureFile?: string) {
	const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
	const args = imageRenderArgs()
	args.pipeline.sources["controlled-render.sh"] = `
printf x >> ${quote(marker)}
${gate ? `while [ ! -f ${quote(gate)} ]; do /bin/sleep 0.01; done 2>/dev/null` : ""}
${failureFile ? `if [ -f ${quote(failureFile)} ]; then /bin/cat ${quote(failureFile)}; exit 1; fi` : ""}
printf %s '${controlledImagePixels.toString("base64")}' | /usr/bin/base64 -d > output.png
printf '{"path":"%s/output.png","mimeType":"image/png","job_id":"%s","parameters":{"seed":42}}' "$PWD" "${"${PWD##*/}"}"
`
	return args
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
