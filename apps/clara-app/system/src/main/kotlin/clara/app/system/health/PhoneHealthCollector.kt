package clara.app.system.health

import android.content.Context
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.changes.DeletionChange
import androidx.health.connect.client.changes.UpsertionChange
import androidx.health.connect.client.records.Record
import androidx.health.connect.client.request.ChangesTokenRequest
import androidx.health.connect.client.request.ReadRecordsRequest
import androidx.health.connect.client.time.TimeRangeFilter
import clara.app.system.automation.PhoneAutomationEventFactory
import clara.app.system.automation.PhoneAutomationEventKind
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.time.Instant
import java.util.UUID
import kotlin.reflect.KClass

sealed interface PhoneHealthSourceChange {
	data class Upsert(
		val record: JsonObject,
	) : PhoneHealthSourceChange

	data class Delete(
		val recordId: String,
	) : PhoneHealthSourceChange
}

data class PhoneHealthRecordPage(
	val records: List<JsonObject>,
	val nextPageToken: String?,
)

data class PhoneHealthChangePage(
	val changes: List<PhoneHealthSourceChange>,
	val nextChangesToken: String,
	val hasMore: Boolean,
	val tokenExpired: Boolean,
)

interface PhoneHealthRecordSource {
	suspend fun changesToken(definition: PhoneHealthRecordDefinition): String

	suspend fun readRecords(
		definition: PhoneHealthRecordDefinition,
		start: Instant,
		end: Instant,
		pageToken: String?,
		observedAt: Long,
	): PhoneHealthRecordPage

	suspend fun changes(
		definition: PhoneHealthRecordDefinition,
		token: String,
		observedAt: Long,
	): PhoneHealthChangePage
}

class AndroidPhoneHealthRecordSource(
	context: Context,
) : PhoneHealthRecordSource {
	private val client by lazy { HealthConnectClient.getOrCreate(context.applicationContext) }

	override suspend fun changesToken(definition: PhoneHealthRecordDefinition): String =
		client.getChangesToken(ChangesTokenRequest(setOf(definition.recordClass)))

	override suspend fun readRecords(
		definition: PhoneHealthRecordDefinition,
		start: Instant,
		end: Instant,
		pageToken: String?,
		observedAt: Long,
	): PhoneHealthRecordPage {
		val response = readRecords(definition.recordClass, start, end, pageToken)
		return PhoneHealthRecordPage(response.first.map { normalizePhoneHealthRecord(it, observedAt) }, response.second)
	}

	override suspend fun changes(
		definition: PhoneHealthRecordDefinition,
		token: String,
		observedAt: Long,
	): PhoneHealthChangePage {
		val response = client.getChanges(token)
		val changes =
			response.changes.map { change ->
				when (change) {
					is UpsertionChange -> {
						val actual = PhoneHealthCatalog.get(change.record)
						require(actual?.id == definition.id) { "Health Connect returned a record outside its scoped token" }
						PhoneHealthSourceChange.Upsert(normalizePhoneHealthRecord(change.record, observedAt))
					}
					is DeletionChange -> PhoneHealthSourceChange.Delete(change.recordId)
					else -> error("Health Connect returned an unsupported change")
				}
			}
		return PhoneHealthChangePage(
			changes = changes,
			nextChangesToken = response.nextChangesToken,
			hasMore = response.hasMore,
			tokenExpired = response.changesTokenExpired,
		)
	}

	@Suppress("UNCHECKED_CAST")
	private suspend fun readRecords(
		recordClass: KClass<out Record>,
		start: Instant,
		end: Instant,
		pageToken: String?,
	): Pair<List<Record>, String?> {
		val typed = recordClass as KClass<Record>
		val response =
			client.readRecords(
				ReadRecordsRequest(
					recordType = typed,
					timeRangeFilter = TimeRangeFilter.between(start, end),
					ascendingOrder = true,
					pageSize = PAGE_SIZE,
					pageToken = pageToken,
				),
			)
		return response.records to response.pageToken
	}

	private companion object {
		const val PAGE_SIZE = 1_000
	}
}

data class PhoneHealthSyncReport(
	val upserts: Int = 0,
	val deletions: Int = 0,
	val batches: Int = 0,
	val synchronizedTypes: Int = 0,
	val errors: List<String> = emptyList(),
) {
	operator fun plus(other: PhoneHealthSyncReport): PhoneHealthSyncReport =
		PhoneHealthSyncReport(
			upserts = upserts + other.upserts,
			deletions = deletions + other.deletions,
			batches = batches + other.batches,
			synchronizedTypes = synchronizedTypes + other.synchronizedTypes,
			errors = errors + other.errors,
		)
}

/** Collects approved Health Connect changes locally; it never opens a network connection. */
class PhoneHealthCollector(
	context: Context,
	private val access: PhoneHealthAccess = PhoneHealthAccess(context),
	private val source: PhoneHealthRecordSource = AndroidPhoneHealthRecordSource(context),
	private val now: () -> Long = System::currentTimeMillis,
	private val batchId: () -> String = { UUID.randomUUID().toString() },
) {
	private val appContext = context.applicationContext

	suspend fun collect(
		db: MirrorDb? = null,
		background: Boolean = false,
	): PhoneHealthSyncReport =
		collectionMutex.withLock {
			val state = access.state()
			if (
				state.availability != PhoneHealthAvailability.AVAILABLE ||
				!state.effective.enabled ||
				state.effective.readTypes.isEmpty() ||
				background && !state.effective.backgroundRead
			) {
				return@withLock PhoneHealthSyncReport()
			}
			var report = PhoneHealthSyncReport()
			for (type in state.effective.readTypes.sorted()) {
				val result =
					runCatching {
						collectType(
							PhoneHealthCatalog.require(type),
							state.effective.historyDays,
							state.effective.retentionDays,
							db,
						)
					}.getOrElse { error ->
						val message = "$type: ${error.safeMessage()}"
						access.recordCollectionError(message)
						PhoneHealthSyncReport(errors = listOf(message))
					}
				report += result
			}
			report
		}

	private suspend fun collectType(
		definition: PhoneHealthRecordDefinition,
		historyDays: Int,
		retentionDays: Int,
		db: MirrorDb?,
	): PhoneHealthSyncReport {
		val currentToken = access.changeToken(definition.id)
		return if (currentToken == null) {
			initialSync(definition, historyDays, retentionDays, db)
		} else {
			incrementalSync(definition, historyDays, retentionDays, currentToken, db)
		}
	}

	private suspend fun initialSync(
		definition: PhoneHealthRecordDefinition,
		historyDays: Int,
		retentionDays: Int,
		db: MirrorDb?,
	): PhoneHealthSyncReport {
		val tokenBeforeRead = source.changesToken(definition)
		val observedAt = now().coerceAtLeast(1)
		val end = Instant.ofEpochMilli(observedAt)
		val start = end.minusSeconds(historyDays * DAY_SECONDS)
		var pageToken: String? = null
		val seenTokens = hashSetOf<String>()
		var report = PhoneHealthSyncReport()
		do {
			val page = source.readRecords(definition, start, end, pageToken, observedAt)
			val changes = page.records.map(PhoneHealthSourceChange::Upsert)
			report += queueChanges(definition, changes, observedAt, retentionDays, emitAutomationEvents = false, db = db)
			pageToken = page.nextPageToken
			if (pageToken != null && !seenTokens.add(pageToken)) error("Health Connect repeated an initial-read page token")
		} while (pageToken != null)
		check(access.saveChangeToken(definition.id, tokenBeforeRead)) { "Health Connect authority changed during collection" }
		access.markCollected(observedAt)
		return report.copy(synchronizedTypes = report.synchronizedTypes + 1)
	}

	private suspend fun incrementalSync(
		definition: PhoneHealthRecordDefinition,
		historyDays: Int,
		retentionDays: Int,
		initialToken: String,
		db: MirrorDb?,
	): PhoneHealthSyncReport {
		var token = initialToken
		val seenTokens = hashSetOf(token)
		var report = PhoneHealthSyncReport()
		var pages = 0
		while (true) {
			if (++pages > MAX_CHANGE_PAGES) error("Health Connect change feed exceeded its safe page limit")
			val observedAt = now().coerceAtLeast(1)
			val page = source.changes(definition, token, observedAt)
			if (page.tokenExpired) {
				access.clearChangeTokens(setOf(definition.id))
				return report + initialSync(definition, historyDays, retentionDays, db)
			}
			val cutoff = observedAt - historyDays * DAY_MS
			val approved =
				page.changes.filter { change ->
					change !is PhoneHealthSourceChange.Upsert || change.record.healthEndTime() >= cutoff
				}
			report += queueChanges(definition, approved, observedAt, retentionDays, emitAutomationEvents = true, db = db)
			check(access.saveChangeToken(definition.id, page.nextChangesToken)) { "Health Connect authority changed during collection" }
			access.markCollected(observedAt)
			token = page.nextChangesToken
			if (!page.hasMore) break
			if (!seenTokens.add(token)) error("Health Connect repeated a change-feed token")
		}
		return report.copy(synchronizedTypes = report.synchronizedTypes + 1)
	}

	private fun queueChanges(
		definition: PhoneHealthRecordDefinition,
		changes: List<PhoneHealthSourceChange>,
		observedAt: Long,
		retentionDays: Int,
		emitAutomationEvents: Boolean,
		db: MirrorDb?,
	): PhoneHealthSyncReport {
		var batches = 0
		for (chunk in changes.chunked(MAX_BATCH_CHANGES)) {
			val id = batchId().lowercase()
			require(UUID_PATTERN.matches(id)) { "Health batch ID is invalid" }
			val payload =
				buildJsonObject {
					put("batchId", id)
					put("observedAt", observedAt)
					put(
						"changes",
						JsonArray(
							chunk.map { change ->
								when (change) {
									is PhoneHealthSourceChange.Upsert ->
										buildJsonObject {
											put("kind", "upsert")
											put("record", change.record)
										}
									is PhoneHealthSourceChange.Delete ->
										buildJsonObject {
											put("kind", "delete")
											put("recordType", definition.id)
											put("recordId", change.recordId)
										}
								}
							},
						),
					)
				}
			val queued =
				withDb(db) { local ->
					val retained = local.enqueuePhoneHealthBatch(payload, "phone-health-batch-$id")
					if (retained) {
						for (change in chunk) {
							when (change) {
								is PhoneHealthSourceChange.Upsert -> {
									val recordId = change.record["recordId"]?.jsonPrimitive?.content ?: error("Health record ID is missing")
									val created = if (emitAutomationEvents) PhoneAutomationEventFactory.health(id, change.record, "created", observedAt, retentionDays) else null
									val updated = if (emitAutomationEvents) PhoneAutomationEventFactory.health(id, change.record, "updated", observedAt, retentionDays) else null
									local.enqueueAutomationSourceChange(
										sourceKey = "health:${definition.id}:$recordId",
										sourceKind = PhoneAutomationEventKind.HEALTH,
										fingerprint = change.record.toString(),
										initialEvent = created,
										changedEvent = updated,
										expiresAt = observedAt + retentionDays * DAY_MS,
										now = observedAt,
										sourceSubject = definition.id,
									)
								}
								is PhoneHealthSourceChange.Delete ->
									local.clearAutomationSourceState("health:${definition.id}:${change.recordId}")
							}
						}
					}
					retained
				}
			check(queued) { "Health Connect batch could not be retained" }
			batches++
		}
		if (batches > 0) DataSyncService.INSTANCE?.nudgeWrites() ?: ClaraBackgroundSync.enqueueCatchUp(appContext)
		return PhoneHealthSyncReport(
			upserts = changes.count { it is PhoneHealthSourceChange.Upsert },
			deletions = changes.count { it is PhoneHealthSourceChange.Delete },
			batches = batches,
		)
	}

	private inline fun <T> withDb(
		db: MirrorDb?,
		block: (MirrorDb) -> T,
	): T = db?.let(block) ?: MirrorDb(appContext).use(block)

	private companion object {
		const val MAX_BATCH_CHANGES = 50
		const val MAX_CHANGE_PAGES = 10_000
		const val DAY_SECONDS = 86_400L
		const val DAY_MS = DAY_SECONDS * 1_000
		val UUID_PATTERN = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
		val collectionMutex = Mutex()
	}
}

private fun JsonObject.healthEndTime(): Long =
	get("endTime")?.jsonPrimitive?.longOrNull ?: get("time")?.jsonPrimitive?.longOrNull ?: 0

private fun Throwable.safeMessage(): String = message?.trim()?.take(500)?.ifBlank { null } ?: "Health Connect collection failed"
