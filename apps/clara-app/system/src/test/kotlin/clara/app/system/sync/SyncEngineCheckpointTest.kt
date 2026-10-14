package clara.app.system.sync

import clara.pipe.core.canonical.canonicalJsonLoose
import clara.pipe.core.canonical.sha256Hex
import clara.pipe.core.canonical.toCValue
import clara.pipe.core.changelog.ChangelogResult
import clara.pipe.core.changelog.MemoryStore
import clara.pipe.core.changelog.computeChangelog
import clara.pipe.core.sync.SyncSink
import clara.pipe.core.sync.SyncState
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Test
import java.io.IOException
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class SyncEngineCheckpointTest {
	@Test
	fun `run tombstones resolve the UUID keyed mirror row by its numeric cursor id`() {
		val rows =
			mapOf(
				"runs:run-a" to """{"rowid":7,"id":"run-a","status":"running"}""",
				"runs:run-b" to """{"rowid":8,"id":"run-b","status":"done"}""",
			)

		assertEquals(listOf("runs:run-a"), runRowKeysForTombstones(rows, setOf(7)))
	}

	@Test
	fun `automation rules and runs participate in every state checkpoint`() {
		assertEquals(true, "automationRules" in MIRROR_STATE_ENTITIES)
		assertEquals(true, "automationRuns" in MIRROR_STATE_ENTITIES)
	}

	@Test
	fun `retired context summaries are not requested in state checkpoints`() {
		assertEquals(false, "contextSummaries" in MIRROR_STATE_ENTITIES)
	}

	@Test
	fun `interrupted multi-batch catch-up resumes from its last verified cursor`() =
		runTest {
			val store =
				MemoryStore(
					log =
						mutableMapOf(
							"messages" to
								(1L..3L).associateWith { id ->
									buildJsonObject {
										put("id", id)
										put("content", "message-$id")
									}
								}.toMutableMap(),
						),
				)
			var checkpoint = JsonObject(emptyMap())
			var requests = 0

			assertFailsWith<IOException> {
				pullAndCheckpointSyncBatches(
					state = SyncState(),
					sink = NoOpSyncSink,
					request = { cursors ->
						requests += 1
						if (requests == 2) throw IOException("transport interrupted")
						serverResponse(store, cursors)
					},
					checkpoint = { checkpoint = JsonObject(it.cursors.toMap()) },
				)
			}

			assertEquals(1L, checkpoint.logCursorId("messages"))
			var firstResumedCursor: Long? = null
			pullAndCheckpointSyncBatches(
				state = SyncState(checkpoint),
				sink = NoOpSyncSink,
				request = { cursors ->
					if (firstResumedCursor == null) firstResumedCursor = cursors.logCursorId("messages")
					serverResponse(store, cursors)
				},
				checkpoint = { checkpoint = JsonObject(it.cursors.toMap()) },
			)

			assertEquals(1L, firstResumedCursor)
			assertEquals(3L, checkpoint.logCursorId("messages"))
		}

	@Test
	fun `multi-batch catch-up pauses at a durable checkpoint for priority work`() =
		runTest {
			val store =
				MemoryStore(
					log =
						mutableMapOf(
							"messages" to
								(1L..3L).associateWith { id ->
									buildJsonObject {
										put("id", id)
										put("content", "message-$id")
									}
								}.toMutableMap(),
						),
				)
			var checkpoint = JsonObject(emptyMap())
			var requests = 0

			pullAndCheckpointSyncBatches(
				state = SyncState(),
				sink = NoOpSyncSink,
				request = { cursors ->
					requests += 1
					serverResponse(store, cursors)
				},
				checkpoint = { checkpoint = JsonObject(it.cursors.toMap()) },
				shouldContinue = { false },
			)

			assertEquals(1, requests)
			assertEquals(1L, checkpoint.logCursorId("messages"))

			pullAndCheckpointSyncBatches(
				state = SyncState(checkpoint),
				sink = NoOpSyncSink,
				request = { cursors ->
					requests += 1
					serverResponse(store, cursors)
				},
				checkpoint = { checkpoint = JsonObject(it.cursors.toMap()) },
			)

			assertEquals(3, requests)
			assertEquals(3L, checkpoint.logCursorId("messages"))
		}

	private fun serverResponse(
		store: MemoryStore,
		cursors: JsonObject,
	): JsonObject {
		val result = computeChangelog(store, cursors, batchCap = 1)
		val productionShape =
			if (result.truncated) {
				val logOnly = JsonObject(result.entities.filterKeys { it == "messages" || it == "runs" })
				ChangelogResult(logOnly, sha256Hex(canonicalJsonLoose(toCValue(logOnly))), true)
			} else {
				result
			}
		return buildJsonObject {
			put("entities", productionShape.entities)
			put("batchSha256", productionShape.batchSha256)
			put("truncated", productionShape.truncated)
		}
	}

	private fun JsonObject.logCursorId(entity: String): Long =
		getValue(entity).jsonObject.getValue("id").jsonPrimitive.long

	private object NoOpSyncSink : SyncSink {
		override fun onLogAdded(
			entity: String,
			rows: List<JsonObject>,
		) = Unit

		override fun onLogDeleted(
			entity: String,
			ids: List<Long>,
		) = Unit

		override fun onStateSnapshot(
			entity: String,
			version: String,
			snapshot: List<JsonObject>,
		) = Unit

		override fun onStateUnchanged(
			entity: String,
			version: String,
		) = Unit
	}
}
