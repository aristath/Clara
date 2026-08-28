package clara.app.system.sync

import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals

class SyncCycleOrderTest {
	@Test
	fun `inbound state is pulled before outbound work`() =
		runTest {
			val calls = mutableListOf<String>()

			runSyncCycle(
				pull = { calls += "pull" },
				drain = {
					calls += "drain"
					false
				},
				reconcile = {
					calls += "reconcile"
					false
				},
			)

			assertEquals(listOf("pull", "drain", "reconcile"), calls)
		}

	@Test
	fun `successful outbound work is pulled back in the same cycle`() =
		runTest {
			val calls = mutableListOf<String>()

			runSyncCycle(
				pull = { calls += "pull" },
				drain = {
					calls += "drain"
					true
				},
				reconcile = {
					calls += "reconcile"
					false
				},
			)

			assertEquals(listOf("pull", "drain", "pull", "reconcile"), calls)
		}

	@Test
	fun `ownership reconciliation is drained and pulled immediately`() =
		runTest {
			val calls = mutableListOf<String>()

			runSyncCycle(
				pull = { calls += "pull" },
				drain = {
					calls += "drain"
					false
				},
				reconcile = {
					calls += "reconcile"
					true
				},
			)

			assertEquals(listOf("pull", "drain", "reconcile", "drain", "pull"), calls)
		}
}
