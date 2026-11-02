import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { parseEnv } from "node:util"

function readFirebaseEnv(root: string): Record<string, string | undefined> {
	try {
		return parseEnv(readFileSync(join(root, ".env"), "utf8"))
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
		throw error
	}
}

function webConfig(env: Record<string, string | undefined>) {
	return {
		web: {
			projectId: env.FIREBASE_PROJECT_ID ?? "",
			appId: env.FIREBASE_WEB_APP_ID ?? "",
			storageBucket: env.FIREBASE_STORAGE_BUCKET ?? "",
			apiKey: env.FIREBASE_WEB_API_KEY ?? "",
			authDomain: env.FIREBASE_AUTH_DOMAIN ?? "",
			messagingSenderId: env.FIREBASE_PROJECT_NUMBER ?? "",
			projectNumber: env.FIREBASE_PROJECT_NUMBER ?? "",
			version: "2",
		},
		vapidKey: env.FIREBASE_VAPID_KEY ?? "",
	}
}

/** Read only the repository's .env file, without changing process.env. */
export function readFirebaseConfig(root: string) {
	return webConfig(readFirebaseEnv(root))
}

function writeJson(path: string, value: unknown): void {
	const text = JSON.stringify(value, null, "\t") + "\n"
	try {
		if (readFileSync(path, "utf8") === text) return
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
	}
	mkdirSync(dirname(path), { recursive: true })
	// The existing .env.* ignore rule also protects an interrupted temporary write.
	const temporary = join(dirname(path), `.env.firebase-${randomUUID()}.tmp`)
	try {
		writeFileSync(temporary, text, { mode: 0o600, flag: "wx", flush: true })
		renameSync(temporary, path)
	} finally {
		rmSync(temporary, { force: true })
	}
}

/** SDK and CLI inputs are generated locally and never committed. */
export function writeFirebaseConfig(root: string, requireAndroid = false): void {
	const env = readFirebaseEnv(root)
	const androidKeys = [
		"FIREBASE_PROJECT_ID",
		"FIREBASE_PROJECT_NUMBER",
		"FIREBASE_ANDROID_APP_ID",
		"FIREBASE_ANDROID_API_KEY",
	]
	const missing = androidKeys.filter((key) => !env[key])
	if (requireAndroid && missing.length)
		throw new Error(`Fill ${missing.join(", ")} in the repository .env before building Android; see .env.example.`)
	writeJson(join(root, "data/firebase.json"), webConfig(env))
	if (env.FIREBASE_PROJECT_ID)
		writeJson(join(root, ".firebaserc"), { projects: { default: env.FIREBASE_PROJECT_ID } })
	if (!missing.length)
		writeJson(join(root, "apps/clara-app/app/google-services.json"), {
			project_info: {
				project_number: env.FIREBASE_PROJECT_NUMBER,
				project_id: env.FIREBASE_PROJECT_ID,
				storage_bucket: env.FIREBASE_STORAGE_BUCKET ?? "",
			},
			client: [
				{
					client_info: {
						mobilesdk_app_id: env.FIREBASE_ANDROID_APP_ID,
						android_client_info: { package_name: "clara.app" },
					},
					oauth_client: [],
					api_key: [{ current_key: env.FIREBASE_ANDROID_API_KEY }],
					services: { appinvite_service: { other_platform_oauth_client: [] } },
				},
			],
			configuration_version: "1",
		})
}
