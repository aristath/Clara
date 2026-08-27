package clara.app.system.health

import android.content.Context
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.records.Record
import androidx.health.connect.client.request.ReadRecordsRequest
import androidx.health.connect.client.time.TimeRangeFilter
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.time.Instant
import kotlin.reflect.KClass

data class PhoneHealthPreviewItem(
	val recordType: String,
	val label: String,
	val dataOriginPackage: String,
	val occurredAt: Long,
	val endedAt: Long?,
	val values: JsonObject,
)

data class PhoneHealthPreviewReport(
	val items: List<PhoneHealthPreviewItem> = emptyList(),
	val unavailableTypes: Set<String> = emptySet(),
	val errors: Map<String, String> = emptyMap(),
)

fun interface PhoneHealthPreviewSource {
	suspend fun latest(
		definition: PhoneHealthRecordDefinition,
		start: Instant,
		end: Instant,
		observedAt: Long,
	): JsonObject?
}

class AndroidPhoneHealthPreviewSource(
	context: Context,
) : PhoneHealthPreviewSource {
	private val client by lazy { HealthConnectClient.getOrCreate(context.applicationContext) }

	@Suppress("UNCHECKED_CAST")
	override suspend fun latest(
		definition: PhoneHealthRecordDefinition,
		start: Instant,
		end: Instant,
		observedAt: Long,
	): JsonObject? {
		val recordType = definition.recordClass as KClass<Record>
		val response =
			client.readRecords(
				ReadRecordsRequest(
					recordType = recordType,
					timeRangeFilter = TimeRangeFilter.between(start, end),
					ascendingOrder = false,
					pageSize = 1,
				),
			)
		return response.records.firstOrNull()?.let { normalizePhoneHealthRecord(it, observedAt) }
	}
}

/** Reads at most one representative record per explicitly granted type and never opens a network connection. */
class PhoneHealthPreviewReader(
	context: Context,
	private val stateSource: suspend () -> PhoneHealthAccessState = { PhoneHealthAccess(context).state() },
	private val source: PhoneHealthPreviewSource = AndroidPhoneHealthPreviewSource(context),
	private val now: () -> Long = System::currentTimeMillis,
) {
	suspend fun preview(
		types: Set<String>,
		historyDays: Int,
	): PhoneHealthPreviewReport =
		coroutineScope {
			require(historyDays in PhoneHealthConfiguration.HISTORY_DAYS) { "Unsupported Health Connect history range" }
			val definitions = types.map(PhoneHealthCatalog::require).sortedBy { it.label }
			val state = stateSource()
			if (state.availability != PhoneHealthAvailability.AVAILABLE) {
				return@coroutineScope PhoneHealthPreviewReport(unavailableTypes = types)
			}
			val unavailable = definitions.filterNot { state.typeGrants[it.id]?.read == true }.mapTo(sortedSetOf()) { it.id }
			val allowedHistoryDays = if (historyDays > 30 && !state.historyReadGranted) 30 else historyDays
			val timestamp = now().coerceAtLeast(1)
			val end = Instant.ofEpochMilli(timestamp)
			val start = end.minusSeconds(allowedHistoryDays.toLong() * 86_400)
			val results =
				definitions.filter { it.id !in unavailable }.map { definition ->
					async {
						runCatching { source.latest(definition, start, end, timestamp) }
							.fold(
								onSuccess = { record -> PreviewResult(definition, record = record) },
								onFailure = { error -> PreviewResult(definition, error = error.safePreviewMessage()) },
							)
					}
				}.awaitAll()
			PhoneHealthPreviewReport(
				items =
					results.mapNotNull { result ->
						result.record?.toPreview(result.definition)
					}.sortedByDescending(PhoneHealthPreviewItem::occurredAt),
				unavailableTypes = unavailable,
				errors = results.mapNotNull { result -> result.error?.let { result.definition.id to it } }.toMap(),
			)
		}
}

private data class PreviewResult(
	val definition: PhoneHealthRecordDefinition,
	val record: JsonObject? = null,
	val error: String? = null,
)

private fun JsonObject.toPreview(definition: PhoneHealthRecordDefinition): PhoneHealthPreviewItem {
	require(get("recordType")?.jsonPrimitive?.content == definition.id) { "Health Connect returned the wrong record type" }
	val occurredAt = get("time")?.jsonPrimitive?.longOrNull ?: get("startTime")?.jsonPrimitive?.longOrNull
	return PhoneHealthPreviewItem(
		recordType = definition.id,
		label = definition.label,
		dataOriginPackage = get("dataOriginPackage")?.jsonPrimitive?.content?.take(256).orEmpty(),
		occurredAt = requireNotNull(occurredAt) { "Health Connect record time is missing" },
		endedAt = get("endTime")?.jsonPrimitive?.longOrNull,
		values = requireNotNull(get("values")?.jsonObject) { "Health Connect record values are missing" },
	)
}

private fun Throwable.safePreviewMessage(): String =
	when (this) {
		is SecurityException -> "Android permission is no longer granted."
		else -> "Health Connect could not read this type."
	}
