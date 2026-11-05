import { telemetryQuery } from "../lib/server/observability/telemetry-engine"
import { startClaraServer } from "./runtime"
import { installServerShutdownHandlers } from "./shutdown"

// Establish the CPU baseline at Core startup, before the first UI sample.
void telemetryQuery("start").catch(() => console.warn("Host telemetry initialization will retry on demand."))
installServerShutdownHandlers(startClaraServer({ legacyProxyMode: process.argv.includes("--legacy-core") }))
