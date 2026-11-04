import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, expect, it } from "vitest"
import { generateImage, ImageOutcomeUnknownError, type ImagePipeline } from "./imagegen"
const directories: string[] = []
const directory = () => {
	const path = mkdtempSync(join(tmpdir(), "image-pipeline-"))
	directories.push(path)
	return path
}
afterEach(() => directories.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })))
const fixture: ImagePipeline = {
	id: "fixture",
	prepare: "prepare.mjs",
	render: "fixture.mjs",
	config: "fixture.json",
	sources: {
		"fixture.mjs": `import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
const input=JSON.parse(readFileSync(process.env.IMAGE_REQUEST_FILE,'utf8'));
if(!existsSync('receipt.json')) {
 writeFileSync('output.bin',input.message);
 writeFileSync('receipt.json',JSON.stringify({path:resolve('output.bin'),mimeType:'image/png',parameters:{message:input.message}}));
 writeFileSync('submissions','1');
 if(input.interrupt) process.exit(3);
}
process.stdout.write(readFileSync('receipt.json','utf8'));`,
	},
}
it("runs a configured alternate script without model, sampler, GPU, or ComfyUI assumptions", async () => {
	const path = directory()
	const result = await generateImage(
		{ pipeline: fixture, settings: { message: "fixture" } },
		{ directory: path, signal: new AbortController().signal },
	)
	expect(result.parameters).toEqual({ message: "fixture" })
	expect(readFileSync(result.path, "utf8")).toBe("fixture")
})
it("recovers script output after losing its return without another submission", async () => {
	const path = directory()
	const options = { directory: path, signal: new AbortController().signal }
	const input = { pipeline: fixture, settings: { message: "retained", interrupt: true } }
	await expect(generateImage(input, options)).rejects.toBeInstanceOf(ImageOutcomeUnknownError)
	const result = await generateImage(input, options)
	expect(readFileSync(result.path, "utf8")).toBe("retained")
	expect(readFileSync(join(path, "submissions"), "utf8")).toBe("1")
})
it("rejects a missing or escaping frozen entrypoint before running it", async () => {
	for (const pipeline of [
		{ ...fixture, render: "missing.py" },
		{ ...fixture, sources: { "../foreign.py": "" } },
	])
		await expect(
			generateImage({ pipeline, settings: {} }, { directory: directory(), signal: new AbortController().signal }),
		).rejects.toThrow()
})
it("does not execute a pre-cancelled request", async () => {
	const controller = new AbortController()
	controller.abort()
	await expect(
		generateImage({ pipeline: fixture, settings: {} }, { directory: directory(), signal: controller.signal }),
	).rejects.toBeInstanceOf(ImageOutcomeUnknownError)
})

it("reports a definite script rejection without inventing an uncertain submission", async () => {
	const pipeline = {
		...fixture,
		sources: {
			"fixture.mjs": `console.log(JSON.stringify({error:'Required weight is missing',outcomeUnknown:false}));process.exit(1)`,
		},
	}
	try {
		await generateImage(
			{ pipeline, settings: {} },
			{ directory: directory(), signal: new AbortController().signal },
		)
		throw new Error("Expected rejection")
	} catch (error) {
		expect(error).not.toBeInstanceOf(ImageOutcomeUnknownError)
		expect((error as Error).message).toBe("Required weight is missing")
	}
})

it.each(["null", "[]", "{}"])("preserves uncertainty for a malformed script failure receipt %s", async (text) => {
	const pipeline = {
		...fixture,
		sources: { "fixture.mjs": `process.stdout.write(${JSON.stringify(text)});process.exit(1)` },
	}
	await expect(
		generateImage({ pipeline, settings: {} }, { directory: directory(), signal: new AbortController().signal }),
	).rejects.toBeInstanceOf(ImageOutcomeUnknownError)
})

it("resolves relative result paths against the script directory", async () => {
	const pipeline = {
		...fixture,
		sources: {
			"fixture.mjs": fixture.sources["fixture.mjs"].replace("path:resolve('output.bin')", "path:'output.bin'"),
		},
	}
	const path = directory()
	const output = await generateImage(
		{ pipeline, settings: { message: "relative" } },
		{ directory: path, signal: new AbortController().signal },
	)
	expect(output.path).toBe(join(path, "output.bin"))
	expect(readFileSync(output.path, "utf8")).toBe("relative")
})
