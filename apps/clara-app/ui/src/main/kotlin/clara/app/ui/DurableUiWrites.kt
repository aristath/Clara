package clara.app.ui

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.concurrent.ConcurrentHashMap

/** Starts local writes before a screen or Activity can disappear. */
internal object DurableUiWrites {
	private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
	private val orderedLanes = ConcurrentHashMap<String, Mutex>()

	fun launch(block: suspend () -> Unit) {
		// Main.immediate enters [block] during the input callback. Repository
		// methods then enqueue onto their serialized IO lane before this returns,
		// so a subsequent Activity restore observes every accepted edit in order.
		scope.launch { block() }
	}

	/**
	 * Preserve causality for durable edits of the same logical field without
	 * blocking unrelated forms. The lane outlives a screen recreation, so an
	 * accepted edit cannot finish after a later action such as Send.
	 */
	fun launchOrdered(
		lane: String,
		block: suspend () -> Unit,
	) {
		scope.launch { orderedLanes.getOrPut(lane) { Mutex() }.withLock { block() } }
	}

	suspend fun <T> runOrdered(
		lane: String,
		block: suspend () -> T,
	): T = orderedLanes.getOrPut(lane) { Mutex() }.withLock { block() }
}
