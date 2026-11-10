import { join } from "node:path"
import { CLARA_DIR } from "../core/paths.ts"
import { conversationStateQuery } from "../chat/state-engine.ts"

export const SUBCONSCIOUS_TOPICS_DIR = join(CLARA_DIR, "subconscious-topics")
export function validTopicName(name: unknown): name is string {
	return conversationStateQuery("topic", { command: "valid", name })
}
export function topicKey(name: string): string {
	return conversationStateQuery("topic", { command: "key", name })
}
function topic<T>(command: string, directory: string, fields: Record<string, unknown> = {}): T {
	return conversationStateQuery("topic", { command, directory, ...fields })
}
export function topicPath(name: string, directory = SUBCONSCIOUS_TOPICS_DIR): string {
	return topic("path", directory, { name })
}
export function readTopic(name: string, directory = SUBCONSCIOUS_TOPICS_DIR): string | null {
	return topic("read", directory, { name })
}
export function listTopics(directory = SUBCONSCIOUS_TOPICS_DIR): string[] {
	return topic("list", directory)
}
export function writeTopic(name: string, content: string, create: boolean, directory = SUBCONSCIOUS_TOPICS_DIR): void {
	const before = topic("prepare", directory, { name, create, mutation: "write" })
	topic("write", directory, { name, content, create, before })
}
export function deleteTopic(name: string, directory = SUBCONSCIOUS_TOPICS_DIR): boolean {
	const before = topic("prepare", directory, { name, mutation: "delete" })
	return topic("delete", directory, { name, before })
}
