package clara.app.ui

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/** Starts local writes before a screen or Activity can disappear. */
internal object DurableUiWrites {
	private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

	fun launch(block: suspend () -> Unit) {
		// Main.immediate enters [block] during the input callback. Repository
		// methods then enqueue onto their serialized IO lane before this returns,
		// so a subsequent Activity restore observes every accepted edit in order.
		scope.launch { block() }
	}
}
