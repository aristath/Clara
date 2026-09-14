package clara.app.system.sync

import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals

class SyncCycleOrderTest {
	@Test
	fun `a local user action is sent to Core before any cache refresh`() =
		runTest {
			val calls = mutableListOf<String>()

			runSyncCycle(
				pull = { calls += "pull" },
				drain = {
					calls += "send"
					false
				},
				reconcile = {
					calls += "reconcile"
					false
				},
				outboundFirst = true,
			)

			assertEquals(listOf("send", "pull", "send", "reconcile"), calls)
		}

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
				outboundFirst = false,
			)

			assertEquals(listOf("pull", "drain", "reconcile"), calls)
		}

	@Test
	fun `successful outbound work is pulled back in the same cycle`() =
		runTest {
			val calls = mutableListOf<String>()
			var pending = true

			runSyncCycle(
				pull = { calls += "pull" },
				drain = {
					calls += "drain"
					pending.also { pending = false }
				},
				reconcile = {
					calls += "reconcile"
					false
				},
			)

			assertEquals(listOf("pull", "drain", "reconcile", "pull", "drain", "reconcile"), calls)
		}

	@Test
	fun `outbound work discovered by a follow-up pull is drained before the bounded cycle exits`() =
		runTest {
			val calls = mutableListOf<String>()
			var pullCount = 0
			var ordinaryWritePending = true
			var notificationReceiptPending = false

			runSyncCycle(
				pull = {
					pullCount += 1
					calls += "pull:$pullCount"
					if (pullCount == 2) notificationReceiptPending = true
				},
				drain = {
					when {
						ordinaryWritePending -> {
							ordinaryWritePending = false
							calls += "drain:ordinary"
							true
						}
						notificationReceiptPending -> {
							notificationReceiptPending = false
							calls += "drain:receipt"
							true
						}
						else -> {
							calls += "drain:empty"
							false
						}
					}
				},
				reconcile = {
					calls += "reconcile"
					false
				},
			)

			assertEquals(
				listOf(
					"pull:1",
					"drain:ordinary",
					"reconcile",
					"pull:2",
					"drain:receipt",
					"reconcile",
					"pull:3",
					"drain:empty",
					"reconcile",
				),
				calls,
			)
		}

	@Test
	fun `ownership reconciliation is drained and pulled immediately`() =
		runTest {
			val calls = mutableListOf<String>()
			var ownershipPending = true

			runSyncCycle(
				pull = { calls += "pull" },
				drain = {
					calls += "drain"
					false
				},
				reconcile = {
					calls += "reconcile"
					ownershipPending.also { ownershipPending = false }
				},
			)

			assertEquals(listOf("pull", "drain", "reconcile", "drain", "pull", "drain", "reconcile"), calls)
		}

	@Test
	fun `catch up continues for as many productive passes as the backlog needs`() =
		runTest {
			var pendingBatches = 12
			var pulls = 0

			runSyncCycle(
				pull = { pulls += 1 },
				drain = {
					if (pendingBatches == 0) false else true.also { pendingBatches -= 1 }
				},
				reconcile = { false },
			)

			assertEquals(0, pendingBatches)
			assertEquals(13, pulls)
		}
}
