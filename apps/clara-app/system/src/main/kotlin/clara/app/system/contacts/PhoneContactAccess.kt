package clara.app.system.contacts

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.ContactsContract
import androidx.core.content.ContextCompat
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

data class PhoneContactSummary(
	val contactId: String,
	val displayName: String,
)

data class PhoneContactAccessState(
	val readGranted: Boolean,
	val consented: Boolean,
	val enabled: Boolean,
	val mode: PhoneContactCollectionMode,
	val fields: Set<PhoneContactField>,
	val retainedContacts: Int,
	val pendingChanges: Int,
	val failedChanges: Int,
	val selectedContacts: List<PhoneContactSummary> = emptyList(),
	val lastCollectedAt: Long? = null,
	val lastSyncedAt: Long? = null,
	val error: String? = null,
)

enum class PhoneContactSyncResult {
	QUEUED,
	UNCHANGED,
	PERMISSION_REQUIRED,
	PROVIDER_UNAVAILABLE,
}

/** Owns explicit consent, scoped Android Contacts reads, local retention, and durable Pipe delivery. */
class PhoneContactAccess(
	context: Context,
) {
	private val appContext = context.applicationContext
	private val preferences = appContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)

	fun hasReadPermission(): Boolean =
		ContextCompat.checkSelfPermission(appContext, Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED

	fun state(): PhoneContactAccessState {
		val summary = withDb(MirrorDb::phoneContactDataSummary)
		val selectedContacts =
			if (mode() == PhoneContactCollectionMode.SELECTED) {
				withDb(MirrorDb::phoneContactCachedRecords).mapNotNull { record ->
					val name = runCatching {
						Json.parseToJsonElement(record.payload).jsonObject["displayName"]?.jsonPrimitive?.content
					}.getOrNull() ?: return@mapNotNull null
					PhoneContactSummary(record.contactId, name)
				}.sortedBy { it.displayName.lowercase() }
			} else {
				emptyList()
			}
		return PhoneContactAccessState(
			readGranted = hasReadPermission(),
			consented = preferences.getBoolean(KEY_CONSENTED, false),
			enabled = preferences.getBoolean(KEY_ENABLED, false),
			mode = mode(),
			fields = fields(),
			retainedContacts = summary.retained,
			pendingChanges = summary.pendingChanges,
			failedChanges = summary.failedChanges,
			selectedContacts = selectedContacts,
			lastCollectedAt = preferences.longOrNull(KEY_LAST_COLLECTED_AT),
			lastSyncedAt = preferences.longOrNull(KEY_LAST_SYNCED_AT),
			error = preferences.getString(KEY_LAST_ERROR, null),
		)
	}

	fun configure(
		mode: PhoneContactCollectionMode,
		fields: Set<PhoneContactField>,
	): PhoneContactSyncResult {
		if (mode == PhoneContactCollectionMode.ALL && !hasReadPermission()) return PhoneContactSyncResult.PERMISSION_REQUIRED
		val previousMode = mode()
		val approvedFields = effectiveFields(mode, fields)
		if (!commitPreferences {
			putBoolean(KEY_CONSENTED, true)
			putBoolean(KEY_ENABLED, true)
			putString(KEY_MODE, mode.wireName)
			putStringSet(KEY_FIELDS, approvedFields.mapTo(mutableSetOf(), PhoneContactField::wireName))
			remove(KEY_LAST_ERROR)
			putBoolean(KEY_SUSPENDED, false)
		}) return providerFailure(IllegalStateException("Contact settings could not be saved locally"))
		return if (mode == PhoneContactCollectionMode.SELECTED && !hasReadPermission()) {
			queueRetainedSelection(approvedFields, retainExisting = previousMode == PhoneContactCollectionMode.SELECTED)
		} else if (mode == PhoneContactCollectionMode.SELECTED && previousMode == PhoneContactCollectionMode.ALL) {
			queueSnapshot(mode, approvedFields, emptyList())
		} else {
			collectAndQueue(mode, approvedFields)
		}
	}

	/** Add or refresh the one contact the user chose in Android's delegated picker. */
	fun addSelectedContact(uri: Uri): PhoneContactSyncResult {
		if (uri.authority != ContactsContract.AUTHORITY) {
			return providerFailure(IllegalArgumentException("The selected item is not an Android contact"))
		}
		val approvedFields = effectiveFields(PhoneContactCollectionMode.SELECTED, fields())
		val selected = runCatching { collectSelectedUri(uri, approvedFields) }.getOrElse {
			return providerFailure(it)
		} ?: return providerFailure(IllegalStateException("The selected contact is no longer available"))
		val records = withDb(MirrorDb::phoneContactCachedRecords).associateByTo(linkedMapOf(), MirrorDb.PhoneContactSnapshotRecord::contactId)
		records[selected.contactId] = selected.toSnapshotRecord()
		if (!commitPreferences {
			putBoolean(KEY_CONSENTED, true)
			putBoolean(KEY_ENABLED, true)
			putString(KEY_MODE, PhoneContactCollectionMode.SELECTED.wireName)
			remove(KEY_LAST_ERROR)
			putBoolean(KEY_SUSPENDED, false)
		}) return providerFailure(IllegalStateException("Contact selection could not be saved locally"))
		return queueSnapshot(PhoneContactCollectionMode.SELECTED, approvedFields, records.values.toList())
	}

	fun removeSelectedContact(contactId: String): PhoneContactSyncResult {
		val current = withDb(MirrorDb::phoneContactCachedRecords)
		val records = current.filterNot { it.contactId == contactId }
		if (records.size == current.size) return PhoneContactSyncResult.UNCHANGED
		return queueSnapshot(PhoneContactCollectionMode.SELECTED, fields(), records)
	}

	/**
	 * Reconcile provider edits and runtime permission revocation. Revocation turns
	 * Core access off but retains encrypted local data for explicit restoration.
	 */
	fun reconcile(db: MirrorDb? = null): PhoneContactSyncResult {
		if (!preferences.getBoolean(KEY_CONSENTED, false) || !preferences.getBoolean(KEY_ENABLED, false)) {
			return PhoneContactSyncResult.UNCHANGED
		}
		if (!hasReadPermission()) {
			if (mode() == PhoneContactCollectionMode.SELECTED) return PhoneContactSyncResult.UNCHANGED
			if (preferences.getBoolean(KEY_SUSPENDED, false)) return PhoneContactSyncResult.UNCHANGED
			val queued =
				withDb(db) { local -> local.disablePhoneContacts(mode().wireName, fields().mapTo(mutableSetOf(), PhoneContactField::wireName)) }
			if (queued) {
				if (!commitPreferences { putBoolean(KEY_SUSPENDED, true); putString(KEY_LAST_ERROR, "Android contact access was revoked") }) {
					return PhoneContactSyncResult.PROVIDER_UNAVAILABLE
				}
				return PhoneContactSyncResult.QUEUED
			}
			return PhoneContactSyncResult.PROVIDER_UNAVAILABLE
		}
		if (!commitPreferences { putBoolean(KEY_SUSPENDED, false) }) return PhoneContactSyncResult.PROVIDER_UNAVAILABLE
		return collectAndQueue(mode(), fields(), db)
	}

	fun disable(): PhoneContactSyncResult {
		val queued =
			withDb { db -> db.disablePhoneContacts(mode().wireName, fields().mapTo(mutableSetOf(), PhoneContactField::wireName)) }
		if (!queued) return PhoneContactSyncResult.PROVIDER_UNAVAILABLE
		val saved = commitPreferences { putBoolean(KEY_ENABLED, false); putBoolean(KEY_SUSPENDED, false) }
		nudge()
		return if (saved) PhoneContactSyncResult.QUEUED else PhoneContactSyncResult.PROVIDER_UNAVAILABLE
	}

	fun deleteData(): PhoneContactSyncResult {
		val queued = withDb { it.purgePhoneContacts() }
		if (!queued) return PhoneContactSyncResult.PROVIDER_UNAVAILABLE
		val saved = commitPreferences { clear() }
		nudge()
		return if (saved) PhoneContactSyncResult.QUEUED else PhoneContactSyncResult.PROVIDER_UNAVAILABLE
	}

	fun retryFailedChanges(): Int {
		val retried = withDb(MirrorDb::retryFailedPhoneContactOutbox)
		if (retried > 0) nudge()
		return retried
	}

	fun markSynced(at: Long = System.currentTimeMillis()) {
		require(at > 0)
		commitPreferences { putLong(KEY_LAST_SYNCED_AT, at); remove(KEY_LAST_ERROR) }
	}

	private fun collectAndQueue(
		mode: PhoneContactCollectionMode,
		fields: Set<PhoneContactField>,
		db: MirrorDb? = null,
	): PhoneContactSyncResult {
		if (db == null) return withDb { collectAndQueue(mode, fields, it) }
		val collected =
			runCatching {
				when (mode) {
					PhoneContactCollectionMode.ALL -> collectAll(fields, db)
					PhoneContactCollectionMode.SELECTED -> collectRetainedSelection(fields, db)
				}
			}.getOrElse { return providerFailure(it) }
		return queueSnapshot(mode, fields, collected.map(PhoneContactPayload::toSnapshotRecord), db)
	}

	private fun collectAll(
		fields: Set<PhoneContactField>,
		db: MirrorDb?,
	): List<PhoneContactPayload> {
		val headers = queryHeaders()
		return payloads(headers, queryData(headers.map(PhoneContactHeader::providerContactId), fields), fields, db)
	}

	private fun collectRetainedSelection(
		fields: Set<PhoneContactField>,
		db: MirrorDb?,
	): List<PhoneContactPayload> {
		val cached = withDb(db, MirrorDb::phoneContactCachedRecords)
		val headers =
			cached.mapNotNull { record ->
				val reference = withDb(db) { it.phoneContactProviderReference(record.contactId) } ?: return@mapNotNull null
				val current = ContactsContract.Contacts.lookupContact(appContext.contentResolver, Uri.parse(reference)) ?: return@mapNotNull null
				queryHeader(current)
			}
		return payloads(headers, queryData(headers.map(PhoneContactHeader::providerContactId), fields), fields, db)
	}

	private fun collectSelectedUri(
		uri: Uri,
		fields: Set<PhoneContactField>,
	): PhoneContactPayload? {
		val header = queryHeader(uri) ?: return null
		val rows = if (hasReadPermission()) queryData(listOf(header.providerContactId), fields) else emptyList()
		return payloads(listOf(header), rows, fields, db = null).single()
	}

	private fun queueRetainedSelection(
		fields: Set<PhoneContactField>,
		retainExisting: Boolean,
	): PhoneContactSyncResult {
		val records =
			if (retainExisting) withDb(MirrorDb::phoneContactCachedRecords) else emptyList()
		return queueSnapshot(
			PhoneContactCollectionMode.SELECTED,
			fields,
			records.map { record ->
				val payload = Json.parseToJsonElement(record.payload).jsonObject
				record.copy(payload = scopedPhoneContactPayload(payload, fields).toString())
			},
		)
	}

	private fun payloads(
		headers: List<PhoneContactHeader>,
		rows: List<PhoneContactDataRow>,
		fields: Set<PhoneContactField>,
		db: MirrorDb?,
	): List<PhoneContactPayload> {
		val observedAt = System.currentTimeMillis().coerceAtLeast(1)
		return phoneContactPayloads(headers, rows, fields, observedAt) { header ->
			withDb(db) { it.phoneContactId(header.providerReference, header.providerIdentity, observedAt) }
		}
	}

	private fun queryHeaders(): List<PhoneContactHeader> {
		val result = mutableListOf<PhoneContactHeader>()
		appContext.contentResolver.query(
			ContactsContract.Contacts.CONTENT_URI,
			HEADER_PROJECTION,
			null,
			null,
			"${ContactsContract.Contacts.DISPLAY_NAME_PRIMARY} COLLATE NOCASE, ${ContactsContract.Contacts._ID}",
		)?.use { cursor ->
			while (cursor.moveToNext()) cursor.header()?.let(result::add)
		} ?: error("Android's contact provider returned no cursor")
		return result
	}

	private fun queryHeader(uri: Uri): PhoneContactHeader? =
		appContext.contentResolver.query(uri, HEADER_PROJECTION, null, null, null)?.use { cursor ->
			if (cursor.moveToFirst()) cursor.header() else null
		}

	private fun android.database.Cursor.header(): PhoneContactHeader? {
		val providerId = getLong(getColumnIndexOrThrow(ContactsContract.Contacts._ID))
		val lookupKey = getString(getColumnIndexOrThrow(ContactsContract.Contacts.LOOKUP_KEY)) ?: return null
		val reference = ContactsContract.Contacts.getLookupUri(providerId, lookupKey)?.toString() ?: return null
		return PhoneContactHeader(
			providerContactId = providerId,
			providerReference = reference,
			displayName = getString(getColumnIndexOrThrow(ContactsContract.Contacts.DISPLAY_NAME_PRIMARY)).orEmpty(),
			sourceUpdatedAt = getLong(getColumnIndexOrThrow(ContactsContract.Contacts.CONTACT_LAST_UPDATED_TIMESTAMP)),
			providerIdentity = lookupKey,
		)
	}

	private fun queryData(
		providerIds: List<Long>,
		fields: Set<PhoneContactField>,
	): List<PhoneContactDataRow> {
		val mimeTypes = requestedContactMimeTypes(fields)
		if (providerIds.isEmpty() || mimeTypes.isEmpty()) return emptyList()
		val result = mutableListOf<PhoneContactDataRow>()
		for (ids in providerIds.distinct().chunked(PROVIDER_QUERY_CHUNK)) {
			val idPlaceholders = ids.joinToString { "?" }
			val mimePlaceholders = mimeTypes.joinToString { "?" }
			val args = ids.map(Long::toString) + mimeTypes
			appContext.contentResolver.query(
				ContactsContract.Data.CONTENT_URI,
				DATA_PROJECTION,
				"${ContactsContract.Data.CONTACT_ID} IN ($idPlaceholders) AND ${ContactsContract.Data.MIMETYPE} IN ($mimePlaceholders)",
				args.toTypedArray(),
				null,
			)?.use { cursor ->
				while (cursor.moveToNext()) {
					val values = buildMap {
						for (index in 1..14) {
							val column = cursor.getColumnIndexOrThrow(DATA_COLUMNS[index - 1])
							if (!cursor.isNull(column)) put(index, cursor.getString(column))
						}
					}
					val photoColumn = cursor.getColumnIndexOrThrow(ContactsContract.Data.DATA15)
					result +=
						PhoneContactDataRow(
							providerContactId = cursor.getLong(cursor.getColumnIndexOrThrow(ContactsContract.Data.CONTACT_ID)),
							mimeType = cursor.getString(cursor.getColumnIndexOrThrow(ContactsContract.Data.MIMETYPE)),
							values = values,
							blob = if (cursor.isNull(photoColumn)) null else cursor.getBlob(photoColumn),
							isPrimary = cursor.getInt(cursor.getColumnIndexOrThrow(ContactsContract.Data.IS_PRIMARY)) == 1,
						)
				}
			} ?: error("Android's contact provider returned no data cursor")
		}
		return result
	}

	private fun queueSnapshot(
		mode: PhoneContactCollectionMode,
		fields: Set<PhoneContactField>,
		records: List<MirrorDb.PhoneContactSnapshotRecord>,
		db: MirrorDb? = null,
	): PhoneContactSyncResult {
		val queued =
			withDb(db) { local ->
				local.replacePhoneContactSnapshot(
					mode.wireName,
					fields.mapTo(mutableSetOf(), PhoneContactField::wireName),
					records,
				)
			}
		if (!queued) {
			providerFailure(IllegalStateException("Contact change could not be queued locally"))
			return PhoneContactSyncResult.PROVIDER_UNAVAILABLE
		}
		commitPreferences {
			putLong(KEY_LAST_COLLECTED_AT, System.currentTimeMillis())
			remove(KEY_LAST_ERROR)
		}
		nudge()
		return PhoneContactSyncResult.QUEUED
	}

	private fun providerFailure(error: Throwable): PhoneContactSyncResult {
		commitPreferences { putString(KEY_LAST_ERROR, error.message ?: "Android contact provider is unavailable") }
		return PhoneContactSyncResult.PROVIDER_UNAVAILABLE
	}

	private fun commitPreferences(block: android.content.SharedPreferences.Editor.() -> Unit): Boolean =
		preferences.edit().let { editor ->
			block(editor)
			editor.commit()
		}

	private fun mode(): PhoneContactCollectionMode = PhoneContactCollectionMode.fromWireName(preferences.getString(KEY_MODE, null))

	private fun effectiveFields(
		mode: PhoneContactCollectionMode,
		fields: Set<PhoneContactField>,
	): Set<PhoneContactField> =
		if (mode == PhoneContactCollectionMode.SELECTED && !hasReadPermission()) {
			setOf(PhoneContactField.NAMES)
		} else {
			fields
		}

	private fun fields(): Set<PhoneContactField> =
		preferences.getStringSet(KEY_FIELDS, null)?.mapNotNullTo(mutableSetOf(), PhoneContactField::fromWireName)
			?: DEFAULT_FIELDS

	private fun nudge() {
		val live = DataSyncService.INSTANCE
		if (live != null) live.contactAccessChanged() else ClaraBackgroundSync.enqueueCatchUp(appContext)
	}

	private inline fun <T> withDb(block: (MirrorDb) -> T): T {
		val live = DataSyncService.INSTANCE
		return live?.db?.let(block) ?: MirrorDb(appContext).use(block)
	}

	private inline fun <T> withDb(
		db: MirrorDb?,
		block: (MirrorDb) -> T,
	): T = db?.let(block) ?: withDb(block)

	private fun android.content.SharedPreferences.longOrNull(key: String): Long? = getLong(key, 0).takeIf { it > 0 }

	private companion object {
		const val PREFERENCES = "phone_contact_access"
		const val KEY_CONSENTED = "consented"
		const val KEY_ENABLED = "enabled"
		const val KEY_MODE = "mode"
		const val KEY_FIELDS = "fields"
		const val KEY_SUSPENDED = "suspended_for_permission"
		const val KEY_LAST_COLLECTED_AT = "last_collected_at"
		const val KEY_LAST_SYNCED_AT = "last_synced_at"
		const val KEY_LAST_ERROR = "last_error"
		const val PROVIDER_QUERY_CHUNK = 400
		val DEFAULT_FIELDS =
			setOf(
				PhoneContactField.NAMES,
				PhoneContactField.PHONE_NUMBERS,
				PhoneContactField.EMAIL_ADDRESSES,
				PhoneContactField.ORGANIZATIONS,
				PhoneContactField.BIRTHDAYS,
				PhoneContactField.RELATIONSHIPS,
			)
		val HEADER_PROJECTION =
			arrayOf(
				ContactsContract.Contacts._ID,
				ContactsContract.Contacts.LOOKUP_KEY,
				ContactsContract.Contacts.DISPLAY_NAME_PRIMARY,
				ContactsContract.Contacts.CONTACT_LAST_UPDATED_TIMESTAMP,
			)
		val DATA_COLUMNS =
			arrayOf(
				ContactsContract.Data.DATA1,
				ContactsContract.Data.DATA2,
				ContactsContract.Data.DATA3,
				ContactsContract.Data.DATA4,
				ContactsContract.Data.DATA5,
				ContactsContract.Data.DATA6,
				ContactsContract.Data.DATA7,
				ContactsContract.Data.DATA8,
				ContactsContract.Data.DATA9,
				ContactsContract.Data.DATA10,
				ContactsContract.Data.DATA11,
				ContactsContract.Data.DATA12,
				ContactsContract.Data.DATA13,
				ContactsContract.Data.DATA14,
				ContactsContract.Data.DATA15,
			)
		val DATA_PROJECTION =
			arrayOf(
				ContactsContract.Data.CONTACT_ID,
				ContactsContract.Data.MIMETYPE,
				ContactsContract.Data.IS_PRIMARY,
				*DATA_COLUMNS,
			)
	}
}

private fun PhoneContactPayload.toSnapshotRecord(): MirrorDb.PhoneContactSnapshotRecord =
	MirrorDb.PhoneContactSnapshotRecord(contactId, payload.toString(), sourceUpdatedAt, observedAt)
