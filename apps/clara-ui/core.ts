import { startClaraServer } from "../../src/server/runtime"
import { installServerShutdownHandlers } from "../../src/server/shutdown"

// Use the workstation's data and model settings without running copied schedules.
installServerShutdownHandlers(
	startClaraServer({ port: 3000, hostname: "127.0.0.1", backgroundServices: false, legacyProxyMode: true }),
)
