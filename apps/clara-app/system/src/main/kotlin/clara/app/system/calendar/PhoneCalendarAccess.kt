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
		if (preferences.getString(KEY_LAST_FINGERPRINT, null) == fingerprint) return CalendarConfigurationResult.UNCHANGED
		val key = "phone-calendar-${UUID.randomUUID()}"
		val live = DataSyncService.INSTANCE.takeIf { db == null }
		val queued =
			live?.enqueueWrite(OP_CONFIGURE, payload, key)
				?: db?.enqueueOutbox(OP_CONFIGURE, payload, key)
				?: MirrorDb(appContext).use { it.enqueueOutbox(OP_CONFIGURE, payload, key) }
		if (!queued) return CalendarConfigurationResult.PROVIDER_UNAVAILABLE
		preferences.edit { putString(KEY_LAST_FINGERPRINT, fingerprint) }
		if (db == null) live?.nudgeWrites() ?: ClaraBackgroundSync.enqueueCatchUp(appContext)
		return CalendarConfigurationResult.QUEUED
	}

	private fun selectedProviderIds(): Set<String> = preferences.getStringSet(KEY_SELECTED_IDS, emptySet()).orEmpty().toSet()

	private fun consented(): Boolean = preferences.getBoolean(KEY_CONSENTED, false)

	private fun hasPermission(permission: String): Boolean =
		ContextCompat.checkSelfPermission(appContext, permission) == PackageManager.PERMISSION_GRANTED

	private companion object {
		const val PREFERENCES = "phone_calendar_access"
		const val KEY_CONSENTED = "consented"
		const val KEY_SELECTED_IDS = "selected_provider_ids"
		const val KEY_LAST_FINGERPRINT = "last_configuration_fingerprint"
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
}

private fun String?.clean(): String? = this?.trim()?.takeIf(String::isNotEmpty)

private fun kotlinx.serialization.json.JsonObjectBuilder.putNullable(
	name: String,
	value: String?,
) = put(name, value?.let(::JsonPrimitive) ?: kotlinx.serialization.json.JsonNull)

private fun String.sha256(): String =
	MessageDigest.getInstance("SHA-256").digest(toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
