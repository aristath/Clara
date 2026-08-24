package clara.app.system.data

import clara.app.system.service.ConnectionSnapshot
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class ClaraRepositoryTest {
	@Test
	fun `screen data follows mirror revisions without polling`() =
		runTest {
			val source = FakeSource()
			val repository = ClaraRepository(source)
			source.data["todos"] = listOf(buildJsonObject { put("id", 1) })

			assertEquals(1, repository.observeRows("todos").first().size)
		}

	@Test
	fun `mutations use the outbox and reads use rpc`() =
		runTest {
			val source = FakeSource()
			val repository = ClaraRepository(source)
			val payload = buildJsonObject { put("title", "Call the bank") }

			assertTrue(repository.mutate("todo.create", payload).isSuccess)
			assertEquals("todo.create", source.lastWrite?.first)
			assertEquals(payload, source.lastWrite?.second)
			assertTrue(repository.read("diagnostics.get").isSuccess)
			assertEquals("diagnostics.get", source.lastRpc)
		}

	private class FakeSource : ClaraDataSource {
		override val connection = MutableStateFlow(ConnectionSnapshot())
		override val revision = MutableStateFlow(0L)
		val data = mutableMapOf<String, List<JsonObject>>()
		var lastWrite: Pair<String, JsonObject>? = null
		var lastRpc: String? = null

		override fun rows(entity: String): List<JsonObject> = data[entity].orEmpty()

		override fun enqueue(
			op: String,
			payload: JsonObject,
		): Boolean {
			lastWrite = op to payload
			return true
		}

		override suspend fun rpc(
			method: String,
			params: JsonObject,
		): JsonElement {
			lastRpc = method
			return buildJsonObject { put("ok", true) }
		}

		override fun close() = Unit
	}
}
