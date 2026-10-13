import { error } from "$lib/server/http-kit"
export function POST(): never {
	error(410, "Chat history is searched directly from Markdown files; embedding indexes are no longer used")
}
