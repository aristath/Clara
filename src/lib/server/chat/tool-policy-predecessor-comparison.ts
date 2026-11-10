import { createHash } from "node:crypto"
import { afterAll, expect } from "vitest"
import { readFileSync } from "node:fs"
import type { createRunToolExposure } from "./tool-exposure"
const path = "packages/conversations/testdata/tool-policy-exposure.json"
const observed: unknown[] = []
const expected = JSON.parse(readFileSync(path, "utf8")) as unknown[]
function normalized(value: unknown): unknown {
	if (typeof value === "string") {
		try {
			return JSON.parse(value, (key, v: unknown) => (key === "lastAttemptAt" ? 0 : v)) as unknown
		} catch {
			return value
		}
	}
	return value
}
// Policy and exposure are unchanged by the intentional view_image description update.
// Compare the captured description while preserving every other value and field.
function predecessorImageDescription(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(predecessorImageDescription)
	if (value && typeof value === "object") {
		const row = value as Record<string, unknown>
		return Object.fromEntries(
			Object.entries(row).map(([key, item]) => [
				key,
				row.name === "view_image" &&
				key === "description" &&
				item ===
					"Inspect an existing image using your own vision. Supply exactly one local path or an owned media asset_id. Reads the original in place and sends pixels directly to your next model turn. Does not copy files, create media-library entries, generate or edit images, or attach the image to chat. Use attach_image to deliberately attach an image, or save_media to save a library item."
					? "See an existing image using your own vision. Supply exactly one local path or an owned media asset_id. Reuses an owned saved image by path or exact file contents, preserving its metadata; imports a new local image only if needed. Loads the actual pixels into your next model turn and displays the image in chat. Use to inspect local images, generated results, or media-library items; read_file only reads text. Does not generate or edit images."
					: predecessorImageDescription(item),
			]),
		)
	}
	return value
}
function record(method: string, args: unknown[], value: unknown, error?: unknown) {
	const item = JSON.parse(
		JSON.stringify({
			test: expect.getState().currentTestName,
			method,
			args,
			...(error
				? { error: { name: (error as Error).name, message: (error as Error).message } }
				: {
						valueHash: createHash("sha256")
							.update(JSON.stringify(predecessorImageDescription(normalized(value ?? null))))
							.digest("hex"),
					}),
		}),
	) as unknown
	expect(item).toEqual(expected[observed.length])
	observed.push(item)
}
afterAll(() => expect(observed).toHaveLength(expected.length))

export function compareToolPolicyPredecessor(create: typeof createRunToolExposure): typeof createRunToolExposure {
	return (input) => {
		const exposure = create(input)
		for (const key of [
			"visibleTools",
			"availableDefinitions",
			"completeStep",
			"execute",
			"dispatch",
			"isDiscoveryTool",
			"discoveryToolNames",
		] as const) {
			const fn = exposure[key]
			if (!fn) continue
			Object.assign(exposure, {
				[key]: (...args: unknown[]) => {
					let value: unknown
					try {
						value = Reflect.apply(fn, exposure, args)
					} catch (error) {
						record(key, args, null, error)
						throw error
					}
					if (value instanceof Promise)
						return (value as Promise<unknown>).then(
							(result) => {
								record(key, args, result)
								return result
							},
							(error) => {
								record(key, args, null, error)
								throw error
							},
						)
					record(key, args, value)
					return value
				},
			})
		}
		return exposure
	}
}
