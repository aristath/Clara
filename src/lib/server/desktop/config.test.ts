import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { SHARED_DIR } from "../core/paths"
import { desktopConfig } from "./config"

it("keeps credentials private to explicitly allowed accounts and a loopback desktop", () => {
	mkdirSync(SHARED_DIR, { recursive: true })
	const config = {
		allowedUserIds: ["user-1"],
		username: "rdp-user",
		password: "secret",
		hostname: "127.0.0.1",
		port: 1024,
		guacdPort: 4822,
	}
	writeFileSync(join(SHARED_DIR, "desktop.json"), JSON.stringify(config))
	expect(desktopConfig("user-1")).toEqual(config)
	expect(desktopConfig("user-2")).toBeNull()
	for (const change of [
		{ hostname: "external.example" },
		{ port: 0 },
		{ guacdPort: 1.5 },
		{ password: "" },
		{ allowedUserIds: "user-1" },
	]) {
		writeFileSync(join(SHARED_DIR, "desktop.json"), JSON.stringify({ ...config, ...change }))
		expect(desktopConfig("user-1")).toBeNull()
	}
	writeFileSync(join(SHARED_DIR, "desktop.json"), "{broken")
	expect(desktopConfig("user-1")).toBeNull()
})
