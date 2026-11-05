import { join } from "node:path"
import { writeFirebaseConfig } from "../../../../scripts/firebase-config.ts"
import { homedir } from "node:os"
import { setTimeout as sleep } from "node:timers/promises"
import {
	authenticationObservation,
	authenticationOwnerAddress,
	retainAuthenticationObservation,
} from "../core/auth-engine"
import { appRoot } from "../core/app-root"
import { CLARA_DIR } from "../core/paths"
import { DEFAULT_USER_ID } from "../core/users"
import { conversationStateQuery } from "../chat/state-engine"

const config = () => {
	const root = appRoot()
	writeFirebaseConfig(root)
	return {
		root: CLARA_DIR,
		authSocketPath: authenticationOwnerAddress().socketPath,
		defaultUser: DEFAULT_USER_ID,
		firebasePath: join(root, "data", "firebase.json"),
		credentialPath: join(homedir(), ".config", "clara", "firebase-service-account.json"),
	}
}
interface RuntimeReply {
	state: { auth?: ReturnType<typeof authenticationObservation> }
	done: boolean
	problems: Record<string, string>
}
let state: unknown
let running: Promise<void> | undefined
let stopping = false
let warning = ""
export function notificationRuntime<T>(command: string): T {
	return conversationStateQuery("push-runtime", {
		command,
		config: config(),
		state,
		auth: authenticationObservation(),
	})
}
function transition(command: string): boolean {
	const reply = notificationRuntime<RuntimeReply>(command)
	state = reply.state
	if (reply.state.auth) retainAuthenticationObservation(reply.state.auth)
	const problems = JSON.stringify(reply.problems)
	if (problems !== warning) {
		warning = problems
		if (Object.keys(reply.problems).length) console.warn("Push delivery retained for recovery:", reply.problems)
	}
	return reply.done
}
export function wakePushDelivery(): void {
	if (!running) return
	try {
		transition("wake")
	} catch {
		/* The supervisor retains the state and reconnects. */
	}
}
export function startPushDelivery(): void {
	if (running) return
	stopping = false
	running = (async () => {
		for (;;) {
			try {
				if (transition(stopping ? "stop" : "start")) return
			} catch (error) {
				const message = String(error)
				if (warning !== message) {
					console.warn("Push delivery waiting for its native owner:", error)
					warning = message
				}
			}
			await sleep(250)
		}
	})().finally(() => {
		running = undefined
	})
}
export async function stopPushDelivery(): Promise<void> {
	if (!running) return
	stopping = true
	try {
		transition("stop")
	} catch {
		/* The retained supervisor completes shutdown after reconnect. */
	}
	await running
}
