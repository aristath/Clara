package clara.app.system.data

import clara.app.system.service.ConnectionSnapshot
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFile
import clara.app.system.files.RemoteFileSource
import clara.app.system.files.UploadResult
import clara.app.system.files.UploadCancellationOutcome
import clara.app.system.files.UploadCancellationState
import clara.app.system.sync.LOCAL_ENTITY_ID
import clara.app.system.sync.LOCAL_ENTITY_REF
import clara.app.system.sync.LOCAL_SESSION_REMOVED_IDS
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Test
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertSame
import kotlin.test.assertTrue

class ClaraRepositoryTest {
	@Test
	fun `screen data follows mirror revisions without polling`() =
		runTest {
			val source = FakeSource()
			val repository = ClaraRepository(source)
			source.data["todos"] = listOf(buildJsonObject { put("id", 1) })

			assertEquals(1, repository.observeRows("todos").first().size)
			assertEquals(0, repository.revision.value)
			source.revision.value = 2
			assertEquals(2, repository.revision.value)
		}

	@Test
	fun `mutations use the outbox and reads use rpc`() =
		runTest {
			val source = FakeSource()
			val repository = ClaraRepository(source, newClientRef = { "11111111-1111-4111-8111-111111111111" })
			val payload = buildJsonObject { put("title", "Call the bank") }

			assertTrue(repository.mutate("todo.create", payload).isSuccess)
			assertEquals("todo.create", source.lastWrite?.first)
			assertEquals("Call the bank", source.lastWrite?.second?.get("title")?.jsonPrimitive?.content)
			assertTrue(source.lastWrite?.second?.get(LOCAL_ENTITY_ID)?.jsonPrimitive?.intOrNull?.let { it < 0 } == true)
			assertEquals("11111111-1111-4111-8111-111111111111", source.lastWrite?.second?.get(LOCAL_ENTITY_REF)?.jsonPrimitive?.content)
			assertTrue(repository.read("diagnostics.get").isSuccess)
			assertEquals("diagnostics.get", source.lastRpc)
			val remote = RemoteFile(RemoteFileSource.ASSET, "asset-1")
			assertTrue(repository.download(remote).isSuccess)
			assertEquals(remote, source.lastDownload)
			val pending = PendingUpload(file = File("upload.bin"), source = RemoteFileSource.WORKSPACE, path = "docs/upload.bin")
			assertTrue(repository.upload(pending).isSuccess)
			assertEquals(pending, source.lastUpload)
			assertTrue(repository.cancelUpload(pending.uploadId).isSuccess)
			assertEquals(pending.uploadId, source.lastCancelledUpload)
			repository.saveDraft("file:notes/today.md", "unfinished")
			assertEquals("unfinished", repository.loadDraft("file:notes/today.md"))
			repository.saveDraft("file:notes/today.md", null)
			assertEquals(null, repository.loadDraft("file:notes/today.md"))
			assertTrue(repository.saveSensitiveDraft("settings:runtime", "private-key").isSuccess)
			assertEquals("private-key", repository.loadSensitiveDraft("settings:runtime"))
			source.sensitiveDraftFailure = IllegalStateException("secure storage full")
			assertTrue(repository.saveSensitiveDraft("settings:runtime", "lost-key").isFailure)
			assertEquals("private-key", repository.loadSensitiveDraft("settings:runtime"))
			source.sensitiveDraftFailure = null
			assertTrue(repository.saveSensitiveDraft("settings:runtime", null).isSuccess)
			assertEquals(null, repository.loadSensitiveDraft("settings:runtime"))
			assertTrue(repository.replaceSensitiveDrafts(mapOf("settings:mcp" to "secret")).isSuccess)
			assertEquals("secret", repository.loadSensitiveDraft("settings:mcp"))
			assertTrue(
				repository.mutateWithSensitiveDraftUpdates(
					"settings.update",
					buildJsonObject { put("secret", "secret") },
					mapOf("settings:mcp" to null),
				).isSuccess,
			)
			assertEquals(null, repository.loadSensitiveDraft("settings:mcp"))
			assertEquals(listOf("todo.create"), repository.failedChanges().map { it.operation })
			assertTrue(repository.retryFailedChange("failed-key-1234").isSuccess)
			assertTrue(repository.discardFailedChange("missing-key-1234").isFailure)
		}

	@Test
	fun `clear chat durably captures the affected mirrored transcript`() {
		val source = FakeSource()
		source.data["messages"] =
			listOf(
				buildJsonObject { put("id", 10); put("session_id", "chat-a") },
				buildJsonObject { put("id", 11); put("session_id", "chat-b") },
				buildJsonObject { put("id", 12); put("session_id", "chat-a") },
			)
		val repository = ClaraRepository(source)

		repository.mutate("session.clear", buildJsonObject { put("sessionId", "chat-a") }).getOrThrow()

		assertEquals(
			listOf("10", "12"),
			(source.lastWrite?.second?.get(LOCAL_SESSION_REMOVED_IDS) as kotlinx.serialization.json.JsonArray).map {
				it.jsonPrimitive.content
			},
		)
	}

	@Test
	fun `entity edits carry the exact projected field base to Core`() {
		val source = FakeSource()
		source.data["todos"] =
			listOf(
				buildJsonObject {
					put("id", 7)
					put("title", "Original")
					put("description", "Untouched")
				},
			)
		val repository = ClaraRepository(source)

		repository.mutate("todo.update", buildJsonObject { put("id", 7); put("title", "Phone edit") }).getOrThrow()

		assertEquals(
			buildJsonObject { put("title", "Original") },
			source.lastWrite?.second?.get("ifMatch"),
		)
	}

	@Test
	fun `normal editor save amends an existing conflict instead of stacking a write`() {
		val source = FakeSource()
		source.conflictAmendResult = ConflictAmendResult.AMENDED
		source.data["events"] = listOf(buildJsonObject { put("id", 4); put("title", "Phone version") })
		val repository = ClaraRepository(source)

		val result =
			repository.mutateWithDraftUpdates(
				"event.update",
				buildJsonObject { put("id", 4); put("title", "Amended version") },
				mapOf("event:4" to null),
			)

		assertTrue(result.isSuccess)
		assertEquals("event.update", source.amendedWrite?.first)
		assertEquals("Amended version", source.amendedWrite?.second?.get("title")?.jsonPrimitive?.content)
		assertEquals(null, source.lastWrite)
	}

	@Test
	@OptIn(ExperimentalCoroutinesApi::class)
	fun `failed changes update after recovery actions and mirror revisions`() =
		runTest {
			val source = FakeSource()
			val repository = ClaraRepository(source)
			val sizes = mutableListOf<Int>()
			val collection =
				backgroundScope.launch {
					repository.observeFailedChanges().collect { sizes += it.size }
				}

			runCurrent()
			assertEquals(listOf(1), sizes)
			assertTrue(repository.retryFailedChange("failed-key-1234").isSuccess)
			runCurrent()
			assertEquals(listOf(1, 0), sizes)
			source.failures += FailedChange("failed-file-1234", "file.write", 1, "read_only")
			source.revision.value += 1
			runCurrent()
			assertEquals(listOf(1, 0, 1), sizes)
			assertTrue(repository.discardFailedChange("failed-file-1234").isSuccess)
			runCurrent()
			assertEquals(listOf(1, 0, 1, 0), sizes)
			collection.cancel()
		}

	@Test
	fun `rpc fallback preserves cached data and the real live failure`() {
		assertEquals(JsonPrimitive("cached"), resolveRpcFallback("\"cached\"", IllegalStateException("live failed")))
		val failure = IllegalStateException("rpc_http_500")
		assertSame(failure, assertFailsWith<IllegalStateException> { resolveRpcFallback(null, failure) })
		assertFailsWith<IllegalStateException> { resolveRpcFallback(null, null) }
		assertSame(failure, assertFailsWith<IllegalStateException> { resolveRpcFallback("{", failure) })
	}

	@Test
	fun `cached RPC reads include durable queued projections`() =
		runTest {
			val source = FakeSource()
			source.rpcResult =
				buildJsonObject {
					put("userPreferences", buildJsonObject { put("workspace", "old") })
					put("device", buildJsonObject { put("defaultModel", "old") })
				}
			val repository = ClaraRepository(source)
			repository.mutate(
				"settings.update",
				buildJsonObject {
					put("scope", "device")
					put("patch", buildJsonObject { put("defaultModel", "queued") })
				},
			).getOrThrow()

			val result = repository.read("settings.get").getOrThrow() as JsonObject

			assertEquals("queued", (result["device"] as JsonObject)["defaultModel"]?.jsonPrimitive?.content)
		}

	@Test
	fun `queued memory remains readable without any prior server snapshot`() =
		runTest {
			val source = FakeSource()
			source.rpcFailure = IllegalStateException("offline")
			val repository = ClaraRepository(source, newClientRef = { "stable-ref" })

			repository.mutate("memory.create", buildJsonObject { put("content", "Available offline") }).getOrThrow()
			val page = repository.read("memory.list", buildJsonObject { put("limit", 25); put("offset", 0) }).getOrThrow() as JsonObject

			assertEquals("Available offline", ((page["items"] as kotlinx.serialization.json.JsonArray).single() as JsonObject)["content"]?.jsonPrimitive?.content)
		}

	@Test
	fun `queued file rename reads through the cached source path`() =
		runTest {
			val source = FakeSource()
			source.rpcResponder = { _, params ->
				if (params["path"]?.jsonPrimitive?.content != "old/note.txt") throw IllegalStateException("offline")
				buildJsonObject {
					put("path", "old/note.txt")
					put("name", "note.txt")
					put("sizeBytes", 5)
					put("updatedAt", "")
					put("mimeType", "text/plain")
					put("textLike", true)
					put("image", false)
					put("content", "hello")
					put("truncated", false)
				}
			}
			val repository = ClaraRepository(source)
			repository.mutate(
				"file.rename",
				buildJsonObject { put("path", "old/note.txt"); put("nextPath", "new/note.txt") },
			).getOrThrow()

			val content = repository.read("files.read", buildJsonObject { put("path", "new/note.txt") }).getOrThrow() as JsonObject

			assertEquals("new/note.txt", content["path"]?.jsonPrimitive?.content)
			assertEquals("hello", content["content"]?.jsonPrimitive?.content)
		}

	private class FakeSource : ClaraDataSource {
		override val connection = MutableStateFlow(ConnectionSnapshot())
		override val revision = MutableStateFlow(0L)
		val data = mutableMapOf<String, List<JsonObject>>()
		var lastWrite: Pair<String, JsonObject>? = null
		var lastRpc: String? = null
		var lastDownload: RemoteFile? = null
		var lastUpload: PendingUpload? = null
		var lastCancelledUpload: String? = null
		var rpcResult: JsonElement = buildJsonObject { put("ok", true) }
		var rpcFailure: Throwable? = null
		var rpcResponder: ((String, JsonObject) -> JsonElement)? = null
		val drafts = mutableMapOf<String, String>()
		val sensitiveDrafts = mutableMapOf<String, String>()
		var sensitiveDraftFailure: Throwable? = null
		var conflictAmendResult = ConflictAmendResult.NOT_FOUND
		var amendedWrite: Pair<String, JsonObject>? = null
		val failures = mutableListOf(FailedChange("failed-key-1234", "todo.create", 1, "title_required"))

		override fun rows(entity: String): List<JsonObject> = data[entity].orEmpty()

		override fun loadDraft(key: String): String? = drafts[key]

		override fun saveDraft(key: String, value: String?) {
			if (value == null) drafts.remove(key) else drafts[key] = value
		}

		override fun loadSensitiveDraft(key: String): String? = sensitiveDrafts[key]

		override fun saveSensitiveDraft(key: String, value: String?) {
			sensitiveDraftFailure?.let { throw it }
			if (value == null) sensitiveDrafts.remove(key) else sensitiveDrafts[key] = value
		}

		override fun replaceSensitiveDrafts(updates: Map<String, String?>): Boolean {
			if (sensitiveDraftFailure != null) return false
			updates.forEach { (key, value) -> if (value == null) sensitiveDrafts.remove(key) else sensitiveDrafts[key] = value }
			return true
		}

		override fun enqueueWithDraftUpdates(
			op: String,
			payload: JsonObject,
			draftUpdates: Map<String, String?>,
		): Boolean {
			lastWrite = op to payload
			draftUpdates.forEach { (key, value) -> if (value == null) drafts.remove(key) else drafts[key] = value }
			return true
		}

		override fun amendFailedConflictWithDraftUpdates(
			op: String,
			payload: JsonObject,
			draftUpdates: Map<String, String?>,
		): ConflictAmendResult {
			if (conflictAmendResult == ConflictAmendResult.AMENDED) amendedWrite = op to payload
			return conflictAmendResult
		}

		override fun enqueueWithSensitiveDraftUpdates(
			op: String,
			payload: JsonObject,
			draftUpdates: Map<String, String?>,
		): Boolean {
			if (sensitiveDraftFailure != null) return false
			lastWrite = op to payload
			draftUpdates.forEach { (key, value) -> if (value == null) sensitiveDrafts.remove(key) else sensitiveDrafts[key] = value }
			return true
		}

		override fun failedChanges(): List<FailedChange> = failures.toList()

		override fun queuedChanges(operations: Set<String>): List<QueuedChange> =
			lastWrite?.takeIf { it.first in operations }?.let { (operation, payload) ->
				listOf(QueuedChange("queued-key", operation, payload, QueuedChangeStatus.PENDING, 0, null))
			}.orEmpty()

		override fun retryFailedChange(idemKey: String): Boolean = failures.removeAll { it.idemKey == idemKey }

		override fun discardFailedChange(idemKey: String): Boolean = failures.removeAll { it.idemKey == idemKey }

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
			rpcResponder?.let { return it(method, params) }
			rpcFailure?.let { throw it }
			return rpcResult
		}

		override suspend fun download(
			remote: RemoteFile,
			expectedSha256: String?,
		): DownloadedFile {
			lastDownload = remote
			return DownloadedFile(File("test"), "test", "application/octet-stream", 0, "0".repeat(64))
		}

		override suspend fun upload(
			pending: PendingUpload,
			onProgress: (sent: Long, total: Long) -> Unit,
		): UploadResult {
			lastUpload = pending
			return UploadResult(pending.uploadId, buildJsonObject { put("path", pending.path ?: "") })
		}

		override suspend fun cancelUpload(uploadId: String): UploadCancellationOutcome {
			lastCancelledUpload = uploadId
			return UploadCancellationOutcome(UploadCancellationState.CANCELLED)
		}

		override fun close() = Unit
	}
}
