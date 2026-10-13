import type { RunMode } from "@clara/shared"
import type { PlaybookDefinitionEntry } from "$lib/types/playbook"
export { readPlaybookRunStream } from "$lib/playbook-run-view"

type PlaybookListItem = PlaybookDefinitionEntry
export type PlaybookPayload = PlaybookDefinitionEntry & { markdown: string }

async function readError(response: Response): Promise<string> {
	try {
		const body = (await response.json()) as { message?: unknown }
		return typeof body.message === "string" ? body.message : response.statusText
	} catch {
		return response.statusText
	}
}

async function expectOk(response: Response): Promise<Response> {
	if (!response.ok) throw new Error(await readError(response))
	return response
}

export async function listPlaybooks(): Promise<PlaybookListItem[]> {
	const response = await expectOk(await fetch("/api/playbooks"))
	return (await response.json()) as PlaybookListItem[]
}

export async function savePlaybookMarkdown(id: string, markdown: string): Promise<PlaybookPayload> {
	const response = await expectOk(
		await fetch(`/api/playbooks/${encodeURIComponent(id)}`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ markdown }),
		}),
	)
	return (await response.json()) as PlaybookPayload
}

export async function deletePlaybook(id: string): Promise<void> {
	await expectOk(await fetch(`/api/playbooks/${encodeURIComponent(id)}`, { method: "DELETE" }))
}

export async function startPlaybookRun(id: string, mode: RunMode): Promise<ReadableStream<Uint8Array>> {
	const response = await expectOk(
		await fetch(`/api/playbooks/${encodeURIComponent(id)}/run`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ mode }),
		}),
	)
	if (!response.body) throw new Error("Empty response")
	return response.body
}

export async function reconnectPlaybookRun(
	id: string,
	signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array> | null> {
	const response = await fetch(`/api/playbooks/${encodeURIComponent(id)}/run`, { signal })
	if (response.status === 204) return null
	await expectOk(response)
	return response.body
}
