import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"
import { createMemoryStore } from "$lib/server/memory/factory"
import { readJsonObjectBody } from "$lib/server/http"
import { isRecord } from "$lib/server/records"
import { memoryDetails, assertMemoryCollection } from "../../request"
import type { MemoryStoreUpdateInput } from "$lib/server/memory/store"
import { MemoryEngineError } from "$lib/server/memory/markdown-engine"

export async function GET({ params, request }: RequestEvent) {
	const settings = await loadSettings()
	assertMemoryCollection(settings, request)
	const memory = await createMemoryStore(settings).get(params.id)
	if (!memory) error(404, "Memory not found")
	return json(memory)
}

export async function DELETE({ params, request }: RequestEvent) {
	const settings = await loadSettings()
	assertMemoryCollection(settings, request)
	await createMemoryStore(settings).delete(params.id)
	return json({ ok: true })
}

export async function PATCH({ params, request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	const input: MemoryStoreUpdateInput = memoryDetails(body)

	if (has(body, "content") || has(body, "memory")) {
		const value = has(body, "content") ? body.content : body.memory
		if (typeof value !== "string") error(400, "content must be a string")
		const content = value.trim()
		if (!content) error(400, "content is required")
		input.content = content
	}

	if (has(body, "tags")) input.tags = memoryTags(body.tags)
	if (has(body, "metadata")) {
		if (!isRecord(body.metadata)) error(400, "metadata must be an object")
		input.metadata = body.metadata
		input.replaceMetadata = true
	}

	if (!Object.keys(input).length) {
		error(400, "Supply at least one memory field to update")
	}
	if (typeof body.expectedHash !== "string" || !body.expectedHash.trim())
		error(400, "expectedHash from the memory you opened is required")
	input.expectedHash = body.expectedHash

	const settings = await loadSettings()
	assertMemoryCollection(settings, request)
	const memory = await createMemoryStore(settings)
		.update(params.id, input)
		.catch((failure: unknown) => {
			if (failure instanceof MemoryEngineError && failure.code === "conflict")
				error(
					409,
					"This memory changed elsewhere. Your edit was not saved. Review the latest version before saving again.",
				)
			throw failure
		})
	if (!memory) error(404, "Memory not found")
	return json(memory)
}

function memoryTags(value: unknown): string[] {
	if (!Array.isArray(value)) error(400, "tags must be an array of strings")
	return value
		.map((item, index) => {
			if (typeof item !== "string") error(400, `tags[${index}] must be a string`)
			return item.trim()
		})
		.filter(Boolean)
}

function has<T extends object>(value: T, key: PropertyKey): boolean {
	return Object.prototype.hasOwnProperty.call(value, key)
}
