import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it } from "vitest"
import { runNativeHelper } from "./javascript-test-helper"

// Clara forwards explicit inputs; the image app owns resolution and execution.
function prepare(input: Record<string, unknown>) {
	const cwd = mkdtempSync(join(tmpdir(), "image-client-"))
	try {
		return JSON.parse(
			runNativeHelper("image", resolve("data/playbooks/generate-clara-image"), cwd, {
				HOME: cwd,
				PATH: cwd,
				...Object.fromEntries(
					Object.entries(input).map(([key, value]) => [
						key,
						typeof value === "string" ? value : JSON.stringify(value),
					]),
				),
			}),
		) as Record<string, unknown>
	} finally {
		rmSync(cwd, { recursive: true, force: true })
	}
}

it("forwards the exact prompt while leaving omitted settings to the image app", () => {
	const prompt = "  Exact appearance.\n\nScene.  "
	expect(prepare({ prompt })).toEqual({ operation: "generate", prompt })
})

it("preserves explicit empty selections, ordered adapters and zero strengths", () => {
	const input = {
		prompt: "A scene",
		model: "app-owned-model",
		presets: [],
		adapters: [
			{ id: "second", strength: 0 },
			{ id: "first", strength: 3 },
		],
	}
	expect(prepare(input)).toEqual({ ...input, operation: "generate" })
})

it("normalizes equivalent manual numeric inputs without adding defaults", () => {
	expect(prepare({ prompt: "Scene", width: "640", height: "480", seed: "0", guidance: "0" })).toEqual({
		operation: "generate",
		prompt: "Scene",
		width: 640,
		height: 480,
		seed: 0,
		guidance: 0,
	})
})

it("forwards edits by owned source ID without resolving geometry or appearance", () => {
	expect(prepare({ operation: "edit", instruction: "Blue shirt", input_path: "owned-image", presets: [] })).toEqual({
		operation: "edit",
		instruction: "Blue shirt",
		prompt: "Blue shirt",
		input_path: "owned-image",
		presets: [],
	})
})

it("preserves the original image-app identity for a variation", () => {
	expect(prepare({ prompt: "Scene", image_app_job: "original-job" })).toEqual({
		operation: "generate",
		prompt: "Scene",
		image_app_job: "original-job",
	})
})

it("rejects a missing generation prompt", () => {
	expect(() => prepare({})).toThrow("prompt is required")
})
it("rejects an edit without its original source", () => {
	expect(() => prepare({ operation: "edit", instruction: "Blue shirt" })).toThrow("input_path is required")
})
it("rejects an unknown operation before rendering", () => {
	expect(() => prepare({ operation: "unknown", prompt: "Scene" })).toThrow("Unknown image operation")
})
