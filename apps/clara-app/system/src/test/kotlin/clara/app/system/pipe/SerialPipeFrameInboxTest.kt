package clara.app.system.pipe

import clara.pipe.core.frames.encodeFrame
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class SerialPipeFrameInboxTest {
	@Test
	fun `dispatches fragmented websocket chunks through one ordered parser`() =
		runBlocking {
			val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
			val received = Channel<String>(Channel.UNLIMITED)
			val errors = Channel<Throwable>(Channel.UNLIMITED)
			val inbox =
				SerialPipeFrameInbox(
					scope = scope,
					onFrame = { frame -> received.send(frame.type()) },
					onError = { error -> errors.trySend(error) },
				)

			try {
				val stream =
					encodeFrame(frame("first", 1)) +
						encodeFrame(frame("second", 2)) +
						encodeFrame(frame("third", 3))

				for (chunk in listOf(stream.copyOfRange(0, 3), stream.copyOfRange(3, 11), stream.copyOfRange(11, 37), stream.copyOfRange(37, stream.size))) {
					inbox.offer(chunk)
				}

				assertEquals("first", withTimeout(1_000) { received.receive() })
				assertEquals("second", withTimeout(1_000) { received.receive() })
				assertEquals("third", withTimeout(1_000) { received.receive() })
				assertNull(withTimeoutOrNull(100) { errors.receive() })
			} finally {
				inbox.close()
				scope.cancel()
			}
		}

	private fun frame(
		type: String,
		seq: Long,
	): JsonObject =
		buildJsonObject {
			put("t", JsonPrimitive(type))
			put("seq", JsonPrimitive(seq))
		}

	private fun JsonObject.type(): String = this["t"]!!.jsonPrimitive.content
}
