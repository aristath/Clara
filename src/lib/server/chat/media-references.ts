import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { USERS_DIR, PLAYBOOKS_DIR, SHARED_DIR, CLARA_DIR } from "../core/paths"
import { parseMarkdownChat, markdownBlocks, parseAction, type StoredAction } from "./markdown"

/** Inspect live uses, not historical tool-result descriptions of generated files. */
export function mediaReferences(): { assets: Set<string>; pending: string } {
	const assets = new Set<string>(),
		pending: string[] = []
	const collect = (value: unknown) => {
		if (value === undefined) return
		const text = typeof value === "string" ? value : JSON.stringify(value)
		for (const id of text.matchAll(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/gi))
			assets.add(id[0])
	}
	const action = (record: StoredAction) => {
		if (
			record.meta.archived ||
			!(["queued", "running", "pending"].includes(String(record.meta.status)) || record.meta.deliveredAt === null)
		)
			return
		collect(record)
		pending.push(JSON.stringify(record))
	}
	const walk = (root: string, visit: (path: string) => void, excluded = new Set<string>()) => {
		if (!existsSync(root)) return
		if (lstatSync(root).isSymbolicLink()) throw new Error("Cannot establish media references through a symlink")
		for (const entry of readdirSync(root, { withFileTypes: true })) {
			if (entry.isSymbolicLink()) throw new Error("Cannot establish media references through a symlink")
			const path = join(root, entry.name)
			if (entry.isDirectory() && !excluded.has(entry.name)) walk(path, visit, excluded)
			else if (entry.isFile()) visit(path)
		}
	}
	if (existsSync(USERS_DIR))
		for (const user of readdirSync(USERS_DIR, { withFileTypes: true })) {
			if (!user.isDirectory()) continue
			const root = join(USERS_DIR, user.name),
				chats = join(root, "chats")
			if (existsSync(chats))
				for (const file of readdirSync(chats)) {
					if (!file.endsWith(".md")) continue
					const chat = parseMarkdownChat(readFileSync(join(chats, file), "utf8"))
					collect(chat.metadata.meta)
					collect(chat.note)
					for (const row of Object.values(chat.state?.queue ?? {}))
						if (["queued", "running"].includes(String((row as { status?: string }).status))) collect(row)
					for (const record of Object.values(chat.actions ?? {})) action(record)
					for (const message of chat.messages) {
						for (const record of Object.values(message.actions ?? {})) action(record)
						for (const part of message.content.parts) {
							if (part.type === "tool_call" || part.type === "tool_result") continue
							collect(part)
						}
					}
				}
			walk(join(root, "actions"), (path) => {
				if (!path.endsWith(".md")) return
				for (const block of markdownBlocks(readFileSync(path, "utf8"))) {
					if (block.kind !== "action") throw new Error("Invalid standalone action")
					action(parseAction(block.metadata, block.body))
				}
			})
			for (const entry of readdirSync(root, { withFileTypes: true })) {
				if (["assets", "chats", "actions"].includes(entry.name)) continue
				const path = join(root, entry.name)
				const visit = (file: string) => {
					if (!/\.(json|md)(\.bak)?$/.test(file)) return
					const text = readFileSync(file, "utf8")
					collect(text)
				}
				if (entry.isDirectory()) walk(path, visit)
				else if (entry.isFile()) visit(path)
			}
		}
	for (const root of [SHARED_DIR, PLAYBOOKS_DIR])
		walk(
			root,
			(path) => {
				if (!/\.(json|md)$/.test(path)) return
				collect(readFileSync(path, "utf8"))
			},
			new Set(["artifacts"]),
		)
	const pendingRuns: string[] = []
	for (const kind of ["queue", "runs"])
		walk(join(CLARA_DIR, "playbook-runtime", kind), (path) => {
			if (!path.endsWith("meta.json")) return
			const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
			const value = (raw.value ?? raw) as Record<string, unknown>
			if (!["queued", "claimed", "running", "waiting"].includes(String(value.status))) return
			const text = JSON.stringify(value)
			collect(text)
			pending.push(text)
			if (typeof value.id === "string") pendingRuns.push(value.id)
			if (typeof value.runId === "string") pendingRuns.push(value.runId)
		})
	if (pendingRuns.length)
		walk(join(PLAYBOOKS_DIR, "artifacts"), (path) => {
			if (path.endsWith(".json") && pendingRuns.some((id) => path.includes(id))) {
				const text = readFileSync(path, "utf8")
				collect(text)
				pending.push(text)
			}
		})

	return { assets, pending: pending.join("\n") }
}
