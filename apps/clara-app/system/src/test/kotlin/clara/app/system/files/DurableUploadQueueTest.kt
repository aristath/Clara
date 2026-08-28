package clara.app.system.files

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.yield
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
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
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

	@Test
	fun `a committed discard is never transferred by foreground or background recovery`() =
		runTest {
			val original = store()
			val pending = original.stageInWorkspaceUri("content://file", "documents")
			val blocked = store(deleteTree = { false })
			assertFalse(blocked.discard(pending.uploadId))
			val calls = AtomicInteger()

			assertFailsWith<LocalUploadException> {
				DurableUploadQueue.upload(blocked, pending) {
					calls.incrementAndGet()
					UploadResult(it.uploadId, buildJsonObject {})
				}
			}
			val report = DurableUploadQueue.drain(blocked) {
				calls.incrementAndGet()
				UploadResult(it.uploadId, buildJsonObject {})
			}

			assertEquals(0, calls.get())
			assertEquals(0, report.attempted)
		}

	@Test
	fun `discard waits for the active transfer transaction before deleting staged bytes`() =
		runTest {
			val store = store()
			val pending = store.stageInWorkspaceUri("content://file", "documents")
			val started = CompletableDeferred<Unit>()
			val release = CompletableDeferred<Unit>()
			val upload =
				async {
					DurableUploadQueue.upload(store, pending) {
						started.complete(Unit)
						release.await()
						UploadResult(it.uploadId, buildJsonObject { put("path", "documents/upload.txt") })
					}
				}
			started.await()
			val discard = async { DurableUploadQueue.discard(store, pending.uploadId) }
			yield()
			assertFalse(discard.isCompleted)

			release.complete(Unit)
			upload.await()
			assertEquals(true, discard.await())
			assertFalse(pending.file.parentFile!!.exists())
		}

	@Test
	fun `cancel persists a final server receipt that won the cancellation race`() =
		runTest {
			val store = store()
			val pending = store.stageInWorkspaceUri("content://file", "documents")
			val receipt = buildJsonObject { put("path", "documents/upload.txt") }

			val completed =
				DurableUploadQueue.cancel(store, pending.uploadId) {
					UploadResult(pending.uploadId, receipt)
				}

			assertEquals(UploadCancellationState.COMPLETED, completed.state)
			assertEquals(receipt, completed.completed?.result)
			assertEquals(receipt, store.find(pending.uploadId)?.completedResult)
			var remoteCalls = 0
			val replay = DurableUploadQueue.cancel(store, pending.uploadId) { remoteCalls += 1; null }
			assertEquals(UploadCancellationState.COMPLETED, replay.state)
			assertEquals(receipt, replay.completed?.result)
			assertEquals(0, remoteCalls)
		}

	@Test
	fun `queued cancellation blocks every uploader and resolves after restart`() =
		runTest {
			val store = store()
			val pending = store.stageInWorkspaceUri("content://file", "documents")
			val queued = DurableUploadQueue.queueCancellation(store, pending.uploadId)
			val uploadCalls = AtomicInteger()

			assertEquals(UploadCancellationState.QUEUED, queued.state)
			assertFailsWith<LocalUploadException> {
				DurableUploadQueue.upload(store, pending) {
					uploadCalls.incrementAndGet()
					UploadResult(it.uploadId, buildJsonObject {})
				}
			}
			assertEquals(0, DurableUploadQueue.drain(store) {
				uploadCalls.incrementAndGet()
				UploadResult(it.uploadId, buildJsonObject {})
			}.attempted)

			val restored = store()
			val cancellations = AtomicInteger()
			val report = DurableUploadQueue.drainCancellations(restored) {
				cancellations.incrementAndGet()
				null
			}

			assertEquals(1, report.attempted)
			assertEquals(1, report.cancelled)
			assertEquals(1, cancellations.get())
			assertEquals(0, uploadCalls.get())
			assertEquals(null, restored.find(pending.uploadId))
		}

	@Test
	fun `failed cancellation recovery retains intent and a later final receipt wins`() =
		runTest {
			val store = store()
			val pending = store.stageInWorkspaceUri("content://file", "documents")
			DurableUploadQueue.queueCancellation(store, pending.uploadId)

			val failed = DurableUploadQueue.drainCancellations(store) { error("offline") }
			assertEquals(1, failed.attempted)
			assertEquals(1, failed.failures.size)
			assertEquals(true, store.find(pending.uploadId)?.cancelPending)

			val receipt = buildJsonObject { put("path", "documents/upload.txt") }
			val completed = DurableUploadQueue.drainCancellations(store) { UploadResult(it.uploadId, receipt) }

			assertEquals(1, completed.completed)
			val restored = assertNotNull(store.find(pending.uploadId))
			assertFalse(restored.cancelPending)
			assertEquals(receipt, restored.completedResult)
		}

	@Test
	fun `failed private deletion remains retryable background work without contacting Clara`() =
		runTest {
			val original = store()
			val pending = original.stageInWorkspaceUri("content://file", "documents")
			val blocked = store(deleteTree = { false })
			assertFalse(blocked.discard(pending.uploadId))
			var remoteCalls = 0

			val report = DurableUploadQueue.drainCancellations(blocked) { remoteCalls += 1; null }

			assertEquals(1, report.deletionPending)
			assertEquals(0, report.attempted)
			assertEquals(0, remoteCalls)
		}

	private fun store(deleteTree: (File) -> Boolean = File::deleteRecursively): LocalUploadStore =
		LocalUploadStore(
			temporary,
			object : UploadDocumentSource {
				override fun inspect(uri: String) = UploadDocument("upload.txt", "text/plain", 4)
				override fun open(uri: String): InputStream = ByteArrayInputStream("test".toByteArray())
			},
			deleteTree = deleteTree,
		)
}
