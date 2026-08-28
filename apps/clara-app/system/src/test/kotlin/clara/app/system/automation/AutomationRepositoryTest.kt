package clara.app.system.automation

import clara.app.system.data.ClaraDataSource
import clara.app.system.data.ClaraRepository
import clara.app.system.data.QueuedChange
import clara.app.system.data.QueuedChangeStatus
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFile
import clara.app.system.files.UploadResult
import clara.app.system.files.UploadCancellationOutcome
import clara.app.system.files.UploadCancellationState
import clara.app.system.service.ConnectionSnapshot
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Test
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AutomationRepositoryTest {
	@Test
	fun `created rules are durable optimistic and use the exact Pipe contract`() {
		val source = FakeSource()
		val core = ClaraRepository(source)
		val id = "30000000-0000-4000-8000-000000000001"
		val repository = AutomationRepository(core, newId = { id }, now = { 100 })
		val draft = devicePhoneDraft(name = "  Quiet hours  ")

		assertEquals(id, repository.create(draft).getOrThrow())
		val write = source.queued.single()
		assertEquals(AutomationRepository.OP_RULE_CREATE, write.operation)
		assertEquals("Quiet hours", write.payload["name"]?.jsonPrimitive?.content)
		assertEquals("device", write.payload["scope"]?.jsonPrimitive?.content)
		val request = write.payload["action"]?.jsonObject?.get("request")?.jsonObject ?: error("missing request")
		assertEquals("volume_adjust", request["kind"]?.jsonPrimitive?.content)
		assertEquals(35, request["levelPercent"]?.jsonPrimitive?.content?.toInt())

		val first = repository.snapshot().rules.single()
		assertEquals("Quiet hours", first.rule.name)
		assertEquals(AutomationChangePhase.QUEUED, first.changes.single().phase)
		assertFalse(first.editable)
		// A new facade represents process recreation and derives the same state only from durable storage.
		assertEquals(first, AutomationRepository(core, now = { 100 }).snapshot().rules.single())
	}

	@Test
	fun `updates use exact revisions and failed changes reveal the synced value`() {
		val source = FakeSource(ruleRows = listOf(json(rule())))
		val repository = AutomationRepository(ClaraRepository(source), now = { 200 })
		val current = repository.snapshot().rules.single().rule

		assertTrue(repository.update(current, AutomationRuleDraft.from(current).copy(name = "Changed")).isSuccess)
		val payload = source.queued.single().payload
		assertEquals(7, payload["expected_revision"]?.jsonPrimitive?.content?.toLong())
		assertEquals("Changed", repository.snapshot().rules.single().rule.name)
		assertTrue(repository.setEnabled(current, false).isFailure)

		source.queued[0] = source.queued[0].copy(status = QueuedChangeStatus.FAILED, attempts = 1, error = "automation_revision_conflict")
		val failed = repository.snapshot().rules.single()
		assertEquals("Morning", failed.rule.name)
		assertTrue(failed.hasFailure)
		assertEquals("automation_revision_conflict", failed.changes.single().error)
	}

	@Test
	fun `archive restore retry and discard retain recoverable state`() {
		val source = FakeSource(ruleRows = listOf(json(rule())))
		val repository = AutomationRepository(ClaraRepository(source), now = { 250 })
		val current = repository.snapshot().rules.single().rule

		assertTrue(repository.archive(current).isSuccess)
		assertTrue(repository.snapshot().rules.single().rule.archived)
		assertEquals(setOf("id", "expected_revision"), source.queued.single().payload.keys)
		source.queued[0] = source.queued[0].copy(status = QueuedChangeStatus.FAILED, attempts = 2, error = "offline")
		val change = repository.snapshot().rules.single().changes.single()
		assertTrue(repository.retry(change).isSuccess)
		assertEquals(QueuedChangeStatus.PENDING, source.queued.single().status)
		source.queued[0] = source.queued[0].copy(status = QueuedChangeStatus.FAILED, error = "automation_revision_conflict")
		assertTrue(repository.discard(repository.snapshot().rules.single().changes.single()).isSuccess)
		assertTrue(source.queued.isEmpty())

		source.ruleRows = listOf(json(rule(archivedAt = 230)))
		val archived = repository.snapshot().rules.single().rule
		assertTrue(repository.restore(archived).isSuccess)
		assertFalse(repository.snapshot().rules.single().rule.archived)
	}

	@Test
	fun `run decisions are optimistic guarded and recoverable`() {
		val source = FakeSource(runRows = listOf(json(run("pending_confirmation"))))
		val repository = AutomationRepository(ClaraRepository(source))
		val pending = repository.snapshot().runs.single().run

		assertTrue(repository.approve(pending).isSuccess)
		val state = repository.snapshot().runs.single()
		assertEquals(AutomationRunDecision.APPROVE, state.decision)
		assertTrue(state.deciding)
		assertTrue(repository.deny(pending).isFailure)
		source.queued[0] = source.queued[0].copy(status = QueuedChangeStatus.FAILED, attempts = 1, error = "automation_run_not_pending")
		assertTrue(repository.snapshot().runs.single().hasFailure)

		source.queued.clear()
		source.runRows = listOf(json(run("pending_execution")))
		val executing = repository.snapshot().runs.single().run
		assertTrue(repository.cancel(executing).isSuccess)
		assertTrue(repository.approve(executing).isFailure)
	}

	@Test
	fun `invalid authority scope and unsafe autonomous commands never enter the outbox`() {
		val source = FakeSource()
		val repository = AutomationRepository(ClaraRepository(source), newId = { "30000000-0000-4000-8000-000000000001" })
		assertTrue(repository.create(devicePhoneDraft().copy(scope = AutomationScope.GLOBAL)).isFailure)
		assertTrue(repository.create(devicePhoneDraft().copy(authority = AutomationAuthority.OBSERVATION)).isFailure)
		val unsafe =
			devicePhoneDraft().copy(
				authority = AutomationAuthority.EXECUTION,
				action = phoneAction("clipboard_read"),
			)
		assertTrue(repository.create(unsafe).isFailure)
		assertTrue(
			repository.create(devicePhoneDraft().copy(authority = AutomationAuthority.EXECUTION, action = phoneAction("alarm_set"))).isFailure,
		)
		assertTrue(
			repository.create(devicePhoneDraft().copy(authority = AutomationAuthority.EXECUTION, action = phoneAction("timer_start"))).isFailure,
		)
		assertTrue(source.queued.isEmpty())
	}

	@Test
	@OptIn(ExperimentalCoroutinesApi::class)
	fun `observers receive local durable mutations without waiting for a network sync`() =
		runTest {
			val source = FakeSource()
			val repository =
				AutomationRepository(
					ClaraRepository(source),
					newId = { "30000000-0000-4000-8000-000000000001" },
					now = { 100 },
				)
			val sizes = mutableListOf<Int>()
			val collection = backgroundScope.launch { repository.observeSnapshot().collect { sizes += it.rules.size } }
			runCurrent()
			assertEquals(listOf(0), sizes)
			repository.create(devicePhoneDraft()).getOrThrow()
			runCurrent()
			assertEquals(listOf(0, 1), sizes)
			collection.cancel()
		}

	private fun devicePhoneDraft(name: String = "Quiet hours"): AutomationRuleDraft =
		AutomationRuleDraft(
			name = name,
			enabled = true,
			scope = AutomationScope.DEVICE,
			trigger = AutomationTrigger(AutomationTriggerKind.CHARGING, json("""{"kind":"charging","state":"connected"}""")),
			action = phoneAction("volume_adjust"),
			authority = AutomationAuthority.CONFIRMATION,
			cooldownMs = 60_000,
			retentionDays = 90,
		)

	private fun phoneAction(kind: String): AutomationAction =
		AutomationAction(
			AutomationActionKind.PHONE_COMMAND,
			json("""{"kind":"phone_command","commandKind":"$kind","payload":{"stream":"media","action":"set","level_percent":35}}"""),
		)

	private fun json(value: String): JsonObject = Json.parseToJsonElement(value).jsonObject

	private fun rule(archivedAt: Long? = null): String =
		"""{"id":"10000000-0000-4000-8000-000000000001","name":"Morning","enabled":true,"scope":"device","trigger":{"kind":"charging","state":"connected"},"action":{"kind":"notify","title":"Ready","body":"Done"},"authority":"confirmation","cooldown_ms":0,"retention_days":90,"created_by":"user:user-1","created_at":1,"updated_at":2,"revision":7,"archived_at":${archivedAt ?: "null"},"last_fired_at":null}"""

	private fun run(status: String): String =
		"""{"id":"20000000-0000-4000-8000-000000000001","rule_id":"10000000-0000-4000-8000-000000000001","rule_name":"Morning","rule_revision":7,"scope":"device","trigger_event_id":"event-1","trigger_kind":"charging","trigger_payload":{"state":"connected"},"action":{"kind":"notify","title":"Ready","body":"Done"},"authority":"confirmation","status":"$status","created_at":10,"completed_at":null,"result":null,"error":null}"""

	private class FakeSource(
		var ruleRows: List<JsonObject> = emptyList(),
		var runRows: List<JsonObject> = emptyList(),
	) : ClaraDataSource {
		override val connection = MutableStateFlow(ConnectionSnapshot())
		override val revision = MutableStateFlow(0L)
		val queued = mutableListOf<QueuedChange>()

		override fun rows(entity: String): List<JsonObject> =
			when (entity) {
				AutomationRepository.RULES_ENTITY -> ruleRows
				AutomationRepository.RUNS_ENTITY -> runRows
				else -> emptyList()
			}

		override fun loadDraft(key: String): String? = null
		override fun saveDraft(key: String, value: String?) = Unit
		override fun loadSensitiveDraft(key: String): String? = null
		override fun saveSensitiveDraft(key: String, value: String?) = Unit

		override fun queuedChanges(operations: Set<String>): List<QueuedChange> = queued.filter { it.operation in operations }

		override fun retryFailedChange(idemKey: String): Boolean {
			val index = queued.indexOfFirst { it.idemKey == idemKey && it.status == QueuedChangeStatus.FAILED }
			if (index < 0) return false
			queued[index] = queued[index].copy(status = QueuedChangeStatus.PENDING, attempts = 0, error = null)
			return true
		}

		override fun discardFailedChange(idemKey: String): Boolean =
			queued.removeAll { it.idemKey == idemKey && it.status == QueuedChangeStatus.FAILED }

		override fun enqueue(op: String, payload: JsonObject): Boolean {
			queued += QueuedChange("idem-${queued.size + 1}", op, payload, QueuedChangeStatus.PENDING, 0, null)
			return true
		}

		override suspend fun rpc(method: String, params: JsonObject): JsonElement = buildJsonObject {}
		override suspend fun download(remote: RemoteFile, expectedSha256: String?): DownloadedFile =
			DownloadedFile(File("unused"), "unused", "application/octet-stream", 0, "0".repeat(64))
		override suspend fun upload(pending: PendingUpload, onProgress: (Long, Long) -> Unit): UploadResult =
			UploadResult(pending.uploadId, buildJsonObject {})
		override suspend fun cancelUpload(uploadId: String): UploadCancellationOutcome =
			UploadCancellationOutcome(UploadCancellationState.CANCELLED)
		override fun close() = Unit
	}
}
