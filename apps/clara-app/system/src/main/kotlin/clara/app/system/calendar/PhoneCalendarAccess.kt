package clara.app.system.calendar

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.database.Cursor
import android.provider.CalendarContract
import androidx.core.content.ContextCompat
import androidx.core.content.edit
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.security.MessageDigest
import java.util.UUID

data class DeviceCalendar(
	val providerCalendarId: String,
	val accountName: String?,
	val accountType: String?,
	val ownerAccount: String?,
	val displayName: String,
	val color: Int?,
	val accessLevel: Int,
	val isPrimary: Boolean,
	val timeZone: String?,
	val writable: Boolean,
)

data class PhoneCalendarAccessState(
	val readGranted: Boolean,
	val writeGranted: Boolean,
	val consented: Boolean,
	val calendars: List<DeviceCalendar>,
	val selectedProviderIds: Set<String>,
	val error: String? = null,
)

enum class CalendarConfigurationResult {
	QUEUED,
	UNCHANGED,
	PERMISSION_REQUIRED,
	PROVIDER_UNAVAILABLE,
}

internal enum class CalendarConfigurationDelivery {
	ACKNOWLEDGED,
	PENDING,
	NEEDS_ENQUEUE,
}

internal data class CalendarConfigurationDeliveryDecision(
	val delivery: CalendarConfigurationDelivery,
	val staleIdemKeys: Set<String> = emptySet(),
)

/**
 * Decide whether an exact calendar configuration is already durable. Pending
 * preference entries are only credible while their matching outbox rows still
 * exist; a missing row means a discarded write or a crash between settlement
 * steps and must never suppress recovery forever.
 */
internal fun calendarConfigurationDeliveryDecision(
	fingerprint: String,
	acknowledgedFingerprint: String?,
	pendingFingerprints: Map<String, String>,
	outboxContains: (String) -> Boolean,
): CalendarConfigurationDeliveryDecision {
	if (acknowledgedFingerprint == fingerprint) {
		return CalendarConfigurationDeliveryDecision(CalendarConfigurationDelivery.ACKNOWLEDGED)
	}
	val matching = pendingFingerprints.filterValues { it == fingerprint }.keys
	if (matching.any(outboxContains)) {
		return CalendarConfigurationDeliveryDecision(CalendarConfigurationDelivery.PENDING)
	}
	return CalendarConfigurationDeliveryDecision(
		CalendarConfigurationDelivery.NEEDS_ENQUEUE,
		staleIdemKeys = matching,
	)
}

internal data class CalendarProviderRow(
	val providerCalendarId: String,
	val accountName: String?,
	val accountType: String?,
	val ownerAccount: String?,
	val displayName: String?,
	val color: Int?,
	val accessLevel: Int,
	val isPrimary: Boolean,
	val timeZone: String?,
)

internal fun calendarFromProviderRow(
	row: CalendarProviderRow,
	writePermissionGranted: Boolean,
): DeviceCalendar =
	DeviceCalendar(
		providerCalendarId = row.providerCalendarId,
		accountName = row.accountName.clean(),
		accountType = row.accountType.clean(),
		ownerAccount = row.ownerAccount.clean(),
		displayName = row.displayName.clean() ?: "Calendar ${row.providerCalendarId}",
		color = row.color,
		accessLevel = row.accessLevel.coerceAtLeast(0),
		isPrimary = row.isPrimary,
		timeZone = row.timeZone.clean(),
		writable = writePermissionGranted && row.accessLevel >= CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR,
	)

internal fun calendarConfigurationPayload(
	calendars: List<DeviceCalendar>,
	selectedProviderIds: Set<String>,
): JsonObject {
	val selected =
		calendars
			.filter { it.providerCalendarId in selectedProviderIds }
			.distinctBy(DeviceCalendar::providerCalendarId)
			.sortedBy(DeviceCalendar::providerCalendarId)
	return buildJsonObject {
		put(
			"calendars",
			JsonArray(
				selected.map { calendar ->
					buildJsonObject {
						put("provider_calendar_id", calendar.providerCalendarId)
						putNullable("account_name", calendar.accountName)
						putNullable("account_type", calendar.accountType)
						putNullable("owner_account", calendar.ownerAccount)
						put("display_name", calendar.displayName)
						put("color", calendar.color?.let(::JsonPrimitive) ?: kotlinx.serialization.json.JsonNull)
						put("access_level", calendar.accessLevel)
						put("is_primary", calendar.isPrimary)
						putNullable("time_zone", calendar.timeZone)
						put("writable", calendar.writable)
						put("selected", true)
					}
				},
			),
		)
	}
}

/**
 * Owns Android calendar consent and provider discovery. Calendar contents are
 * not read here: Core receives only descriptors the user explicitly selected.
 */
class PhoneCalendarAccess(
	context: Context,
) {
	private val appContext = context.applicationContext
	private val preferences = appContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)

	fun hasReadPermission(): Boolean = hasPermission(Manifest.permission.READ_CALENDAR)

	fun hasWritePermission(): Boolean = hasPermission(Manifest.permission.WRITE_CALENDAR)

	fun state(): PhoneCalendarAccessState {
		val read = hasReadPermission()
		val write = hasWritePermission()
		val selected = selectedProviderIds()
		if (!read) {
			return PhoneCalendarAccessState(read, write, consented(), emptyList(), selected)
		}
		return runCatching { queryCalendars(write) }
			.fold(
				onSuccess = { PhoneCalendarAccessState(read, write, consented(), it, selected) },
				onFailure = {
					PhoneCalendarAccessState(
						read,
						write,
						consented(),
						emptyList(),
						selected,
						it.message ?: "Android calendar provider is unavailable",
					)
				},
			)
	}

	/** Persist the exact user selection and notify Core through the durable Pipe outbox. */
	fun configure(selectedProviderIds: Set<String>): CalendarConfigurationResult {
		if (!hasReadPermission()) return CalendarConfigurationResult.PERMISSION_REQUIRED
		val calendars = runCatching { queryCalendars(hasWritePermission()) }.getOrElse {
			return CalendarConfigurationResult.PROVIDER_UNAVAILABLE
		}
		val availableIds = calendars.mapTo(mutableSetOf(), DeviceCalendar::providerCalendarId)
		val selected = selectedProviderIds.intersect(availableIds)
		preferences.edit {
			putBoolean(KEY_CONSENTED, true)
			putStringSet(KEY_SELECTED_IDS, selected)
		}
		return enqueueConfiguration(calendarConfigurationPayload(calendars, selected))
	}

	/**
	 * Reconcile permission/provider changes without deleting linkage records.
	 * An empty descriptor list marks prior calendars unavailable on Core.
	 */
	fun reconcile(): CalendarConfigurationResult {
		return reconcileUsing(db = null)
	}

	internal fun reconcile(db: MirrorDb): CalendarConfigurationResult = reconcileUsing(db)

	private fun reconcileUsing(db: MirrorDb?): CalendarConfigurationResult {
		if (!consented()) return CalendarConfigurationResult.UNCHANGED
		if (!hasReadPermission()) return enqueueConfiguration(calendarConfigurationPayload(emptyList(), emptySet()), db)
		val calendars = runCatching { queryCalendars(hasWritePermission()) }.getOrElse {
			return CalendarConfigurationResult.PROVIDER_UNAVAILABLE
		}
		return enqueueConfiguration(calendarConfigurationPayload(calendars, selectedProviderIds()), db)
	}

	private fun queryCalendars(writePermissionGranted: Boolean): List<DeviceCalendar> {
		val cursor =
			appContext.contentResolver.query(
				CalendarContract.Calendars.CONTENT_URI,
				PROJECTION,
				null,
				null,
				"${CalendarContract.Calendars.CALENDAR_DISPLAY_NAME} COLLATE NOCASE, ${CalendarContract.Calendars._ID}",
			) ?: error("Android calendar provider returned no result")
		return cursor.use { rows ->
			buildList {
				while (rows.moveToNext()) add(calendarFromProviderRow(rows.providerRow(), writePermissionGranted))
			}
		}
	}

	private fun Cursor.providerRow(): CalendarProviderRow =
		CalendarProviderRow(
			providerCalendarId = getLong(column(CalendarContract.Calendars._ID)).toString(),
			accountName = nullableString(CalendarContract.Calendars.ACCOUNT_NAME),
			accountType = nullableString(CalendarContract.Calendars.ACCOUNT_TYPE),
			ownerAccount = nullableString(CalendarContract.Calendars.OWNER_ACCOUNT),
			displayName = nullableString(CalendarContract.Calendars.CALENDAR_DISPLAY_NAME),
			color = nullableInt(CalendarContract.Calendars.CALENDAR_COLOR),
			accessLevel = getInt(column(CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL)),
			isPrimary = nullableInt(CalendarContract.Calendars.IS_PRIMARY) == 1,
			timeZone = nullableString(CalendarContract.Calendars.CALENDAR_TIME_ZONE),
		)

	private fun Cursor.column(name: String): Int = getColumnIndexOrThrow(name)

	private fun Cursor.nullableString(name: String): String? = column(name).let { if (isNull(it)) null else getString(it) }

	private fun Cursor.nullableInt(name: String): Int? = column(name).let { if (isNull(it)) null else getInt(it) }

	private fun enqueueConfiguration(
		payload: JsonObject,
		db: MirrorDb? = null,
	): CalendarConfigurationResult {
		val fingerprint = payload.toString().sha256()
		val live = DataSyncService.INSTANCE.takeIf { db == null }
		val target = db ?: live?.db
		if (target != null) return enqueueConfiguration(payload, fingerprint, target, live, scheduleCatchUp = false)
		return MirrorDb(appContext).use { local ->
			enqueueConfiguration(payload, fingerprint, local, live = null, scheduleCatchUp = true)
		}
	}

	private fun enqueueConfiguration(
		payload: JsonObject,
		fingerprint: String,
		db: MirrorDb,
		live: DataSyncService?,
		scheduleCatchUp: Boolean,
	): CalendarConfigurationResult {
		val pending = pendingConfigurationFingerprints()
		val decision =
			calendarConfigurationDeliveryDecision(
				fingerprint,
				preferences.getString(KEY_ACKNOWLEDGED_FINGERPRINT, null),
				pending,
			) { db.outboxItem(it) != null }
		if (decision.delivery != CalendarConfigurationDelivery.NEEDS_ENQUEUE) {
			return CalendarConfigurationResult.UNCHANGED
		}
		if (decision.staleIdemKeys.isNotEmpty()) {
			preferences.edit(commit = true) {
				for (idemKey in decision.staleIdemKeys) remove(pendingPreferenceKey(idemKey))
			}
		}

		val key = "phone-calendar-${UUID.randomUUID()}"
		val pendingStored =
			preferences
				.edit()
				.putString(pendingPreferenceKey(key), fingerprint)
				.remove(KEY_LEGACY_LAST_FINGERPRINT)
				.commit()
		if (!pendingStored) {
			return CalendarConfigurationResult.PROVIDER_UNAVAILABLE
		}
		val queued = live?.enqueueWrite(OP_CONFIGURE, payload, key) ?: db.enqueueOutbox(OP_CONFIGURE, payload, key)
		if (!queued) {
			preferences.edit(commit = true) { remove(pendingPreferenceKey(key)) }
			return CalendarConfigurationResult.PROVIDER_UNAVAILABLE
		}
		if (scheduleCatchUp) ClaraBackgroundSync.enqueueCatchUp(appContext)
		return CalendarConfigurationResult.QUEUED
	}

	/** Mark only the exact Core-acknowledged outbox write as durable. */
	fun markConfigurationAcknowledged(
		idemKey: String,
		db: MirrorDb,
	) {
		if (!idemKey.startsWith(IDEM_PREFIX)) return
		val preferenceKey = pendingPreferenceKey(idemKey)
		val fingerprint =
			preferences.getString(preferenceKey, null)
				?: db.outboxItem(idemKey)?.takeIf { it.op == OP_CONFIGURE }?.payload?.sha256()
				?: return
		preferences.edit(commit = true) {
			putString(KEY_ACKNOWLEDGED_FINGERPRINT, fingerprint)
			remove(preferenceKey)
			remove(KEY_LEGACY_LAST_FINGERPRINT)
		}
	}

	private fun pendingConfigurationFingerprints(): Map<String, String> =
		preferences.all.entries.mapNotNull { (key, value) ->
			if (!key.startsWith(KEY_PENDING_PREFIX) || value !is String) return@mapNotNull null
			key.removePrefix(KEY_PENDING_PREFIX) to value
		}.toMap()

	private fun selectedProviderIds(): Set<String> = preferences.getStringSet(KEY_SELECTED_IDS, emptySet()).orEmpty().toSet()

	private fun consented(): Boolean = preferences.getBoolean(KEY_CONSENTED, false)

	private fun hasPermission(permission: String): Boolean =
		ContextCompat.checkSelfPermission(appContext, permission) == PackageManager.PERMISSION_GRANTED

	private companion object {
		const val PREFERENCES = "phone_calendar_access"
		const val KEY_CONSENTED = "consented"
		const val KEY_SELECTED_IDS = "selected_provider_ids"
		const val KEY_ACKNOWLEDGED_FINGERPRINT = "acknowledged_configuration_fingerprint_v2"
		const val KEY_PENDING_PREFIX = "pending_configuration_fingerprint_v2:"
		const val KEY_LEGACY_LAST_FINGERPRINT = "last_configuration_fingerprint"
		const val IDEM_PREFIX = "phone-calendar-"
		const val OP_CONFIGURE = "phone.calendar.configure"
		val PROJECTION =
			arrayOf(
				CalendarContract.Calendars._ID,
				CalendarContract.Calendars.ACCOUNT_NAME,
				CalendarContract.Calendars.ACCOUNT_TYPE,
				CalendarContract.Calendars.OWNER_ACCOUNT,
				CalendarContract.Calendars.CALENDAR_DISPLAY_NAME,
				CalendarContract.Calendars.CALENDAR_COLOR,
				CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL,
				CalendarContract.Calendars.IS_PRIMARY,
				CalendarContract.Calendars.CALENDAR_TIME_ZONE,
			)
	}

	private fun pendingPreferenceKey(idemKey: String): String = "$KEY_PENDING_PREFIX$idemKey"
}

private fun String?.clean(): String? = this?.trim()?.takeIf(String::isNotEmpty)

private fun kotlinx.serialization.json.JsonObjectBuilder.putNullable(
	name: String,
	value: String?,
) = put(name, value?.let(::JsonPrimitive) ?: kotlinx.serialization.json.JsonNull)

private fun String.sha256(): String =
	MessageDigest.getInstance("SHA-256").digest(toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
