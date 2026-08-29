package clara.app.system.service

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Process-wide ownership of Clara's authenticated Tor pipe.
 *
 * A foreground service can start while a bounded WorkManager catch-up is
 * still unwinding. Cancellation is cooperative, so cancellation alone cannot
 * guarantee that their sockets and sync engines do not overlap. This mutex
 * makes that ownership invariant explicit.
 */
internal object PipeTransportCoordinator {
	private val transport = Mutex()

	suspend fun <T> withTransport(block: suspend () -> T): T = transport.withLock { block() }
}
