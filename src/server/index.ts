import { startClaraServer } from "./runtime"
import { installServerShutdownHandlers } from "./shutdown"

installServerShutdownHandlers(await startClaraServer())
