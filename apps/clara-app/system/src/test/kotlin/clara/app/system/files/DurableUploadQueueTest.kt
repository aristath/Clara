package clara.app.system.files

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.delay
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.io.TempDir
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull

class DurableUploadQueueTest {
	@TempDir
	lateinit var temporary: File

	@Test
	fun `concurrent observers transfer a staged upload exactly once`() =
		runTest {
			val store = store()
			val pending = store.stageInWorkspaceUri("content://file", "documents")
			val calls = AtomicInteger()
			val receipt = buildJsonObject { put("path", "documents/upload.txt") }

			listOf(1, 2).map {
				async {
					DurableUploadQueue.upload(store, pending) { current ->
						calls.incrementAndGet()
						delay(10)
						UploadResult(current.uploadId, receipt)
					}
				}
			}.awaitAll()

			assertEquals(1, calls.get())
			assertEquals(receipt, store.pending().single().completedResult)
		}

	@Test
	fun `background drain retains completion until the UI consumes it`() =
		runTest {
			val store = store()
			val pending = store.stageInWorkspaceUri("content://file", "documents")
			val receipt = buildJsonObject { put("path", "documents/upload.txt") }

			val report = DurableUploadQueue.drain(store) { UploadResult(it.uploadId, receipt) }

			assertEquals(1, report.attempted)
			assertEquals(1, report.completed)
			assertEquals(emptyList(), report.failures)
			val restored = assertNotNull(store.find(pending.uploadId))
			assertEquals(receipt, restored.completedResult)
		}

	private fun store(): LocalUploadStore =
		LocalUploadStore(
			temporary,
			object : UploadDocumentSource {
				override fun inspect(uri: String) = UploadDocument("upload.txt", "text/plain", 4)
				override fun open(uri: String): InputStream = ByteArrayInputStream("test".toByteArray())
			},
		)
}
