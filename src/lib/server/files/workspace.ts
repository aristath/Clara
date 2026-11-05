import { domainQueryAsync } from "../core/domain-client.ts"
import { decodeGoReply } from "../core/go-engine.ts"
import { openDomainFile } from "../core/domain-file.ts"

export function openWorkspaceReadStream(path: string, signal?: AbortSignal) {
	return openDomainFile(path, signal)
}
/** The Go owner validates both the requested and canonical filesystem path. */
export async function inspectWorkspaceFile(
	path: string,
): Promise<{ path: string; absolutePath: string; filename: string; sizeBytes: number; mimeType: string }> {
	const reply = await domainQueryAsync<{
		path: string
		absolutePath: string
		filename: string
		sizeBytes: number
		mimeType: string
	}>({ domain: "workspace", op: "inspect", path: String(path ?? "") })
	if (reply.error !== undefined) decodeGoReply({ error: reply.error, errno: reply.errno })
	return reply.result
}
export async function mimeTypeFor(path: string): Promise<string> {
	const reply = await domainQueryAsync<string>({ domain: "workspace", op: "mime-type", path })
	if (reply.error !== undefined) decodeGoReply({ error: reply.error, errno: reply.errno })
	return reply.result
}
