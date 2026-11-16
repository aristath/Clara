import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test, onTestFinished } from "vitest"
import { readFirebaseConfig, writeFirebaseConfig } from "../../../../scripts/firebase-config.ts"

const example = `
# These intentionally invalid values cannot identify a real Firebase project.
FIREBASE_PROJECT_ID="INVALID-FIREBASE-PROJECT"
FIREBASE_PROJECT_NUMBER="INVALID-PROJECT-NUMBER"
FIREBASE_STORAGE_BUCKET="storage.example.invalid"
FIREBASE_AUTH_DOMAIN="auth.example.invalid"
FIREBASE_WEB_APP_ID="INVALID-WEB-APP-ID"
FIREBASE_WEB_API_KEY="INVALID-WEB-API-KEY#quoted"
FIREBASE_VAPID_KEY="INVALID-VAPID-KEY"
FIREBASE_ANDROID_APP_ID="INVALID-ANDROID-APP-ID"
FIREBASE_ANDROID_API_KEY="INVALID-ANDROID-API-KEY"
`
const files = [".firebaserc", "data/firebase.json", "apps/clara-app/app/google-services.json"]
const json = (root: string, path: string) =>
	JSON.parse(readFileSync(join(root, path), "utf8")) as {
		projects: { default: string }
		vapidKey: string
		project_info: { project_id: string; project_number: string }
		client: { client_info: { mobilesdk_app_id: string }; api_key: { current_key: string }[] }[]
	}

test("maps one .env to Core, web, Android and CLI without changing process.env", () => {
	const root = mkdtempSync(join(tmpdir(), "clara-firebase-env-"))
	onTestFinished(() => rmSync(root, { recursive: true, force: true }))
	writeFileSync(join(root, ".env"), example)
	const before = JSON.stringify({ ...process.env })
	writeFirebaseConfig(root, true)
	assert.ok(JSON.stringify({ ...process.env }) === before, "The loader must leave process.env unchanged")
	assert.deepEqual(json(root, "data/firebase.json"), readFirebaseConfig(root))
	assert.equal(readFirebaseConfig(root).web.apiKey, "INVALID-WEB-API-KEY#quoted")
	assert.equal(json(root, ".firebaserc").projects.default, "INVALID-FIREBASE-PROJECT")
	const android = json(root, "apps/clara-app/app/google-services.json")
	assert.equal(android.project_info.project_id, "INVALID-FIREBASE-PROJECT")
	assert.equal(android.project_info.project_number, "INVALID-PROJECT-NUMBER")
	assert.equal(android.client[0].client_info.mobilesdk_app_id, "INVALID-ANDROID-APP-ID")
	assert.equal(android.client[0].api_key[0].current_key, "INVALID-ANDROID-API-KEY")
	for (const path of files) assert.equal(statSync(join(root, path)).mode & 0o777, 0o600)
})

test("supports a checkout without .env and reports missing Android configuration", () => {
	const root = mkdtempSync(join(tmpdir(), "clara-firebase-empty-"))
	onTestFinished(() => rmSync(root, { recursive: true, force: true }))
	assert.equal(readFirebaseConfig(root).web.projectId, "")
	writeFirebaseConfig(root)
	assert.equal(json(root, "data/firebase.json").vapidKey, "")
	assert.throws(() => writeFirebaseConfig(root, true), /repository \.env before building Android/)
})

test("refreshes SDK files after an edit and leaves identical generated files untouched", () => {
	const root = mkdtempSync(join(tmpdir(), "clara-firebase-update-"))
	onTestFinished(() => rmSync(root, { recursive: true, force: true }))
	writeFileSync(join(root, ".env"), example)
	writeFirebaseConfig(root, true)
	const before = files.map((path) => statSync(join(root, path)).mtimeMs)
	writeFirebaseConfig(root, true)
	assert.deepEqual(
		files.map((path) => statSync(join(root, path)).mtimeMs),
		before,
	)
	writeFileSync(join(root, ".env"), example.replace("INVALID-FIREBASE-PROJECT", "INVALID-UPDATED-PROJECT"))
	writeFirebaseConfig(root, true)
	assert.equal(readFirebaseConfig(root).web.projectId, "INVALID-UPDATED-PROJECT")
	assert.equal(json(root, ".firebaserc").projects.default, "INVALID-UPDATED-PROJECT")
	assert.equal(
		json(root, "apps/clara-app/app/google-services.json").project_info.project_id,
		"INVALID-UPDATED-PROJECT",
	)
})

test("preserves .env and existing outputs through a blocked write, then completes on retry", () => {
	const root = mkdtempSync(join(tmpdir(), "clara-firebase-retry-"))
	onTestFinished(() => rmSync(root, { recursive: true, force: true }))
	writeFileSync(join(root, ".env"), example)
	writeFirebaseConfig(root, true)
	const android = readFileSync(join(root, files[2]), "utf8")
	rmSync(join(root, "data"), { recursive: true })
	writeFileSync(join(root, "data"), "unavailable directory")
	assert.throws(() => writeFirebaseConfig(root, true))
	assert.equal(readFileSync(join(root, ".env"), "utf8"), example)
	assert.equal(readFileSync(join(root, files[2]), "utf8"), android)
	rmSync(join(root, "data"))
	mkdirSync(join(root, "data"))
	writeFirebaseConfig(root, true)
	assert.deepEqual(json(root, files[1]), readFirebaseConfig(root))
	for (const path of files)
		assert.equal(
			readdirSync(dirname(join(root, path))).some((name) => name.endsWith(".tmp")),
			false,
		)
})
