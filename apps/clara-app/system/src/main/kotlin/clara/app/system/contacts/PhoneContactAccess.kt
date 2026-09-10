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
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicLong

data class PhoneContactSummary(
	val contactId: String,
	val displayName: String,
)

data class PhoneContactAccessState(
	val readGranted: Boolean,
	val writeGranted: Boolean,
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

/** Owns consent, scoped Android Contacts reads, provider cursors, and durable Pipe delivery. */
class PhoneContactAccess(
	context: Context,
) {
	private val appContext = context.applicationContext
	private val preferences = appContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)

	fun hasReadPermission(): Boolean =
		ContextCompat.checkSelfPermission(appContext, Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED

	fun hasWritePermission(): Boolean =
		ContextCompat.checkSelfPermission(appContext, Manifest.permission.WRITE_CONTACTS) == PackageManager.PERMISSION_GRANTED

	fun state(): PhoneContactAccessState {
		val summary = withDb(MirrorDb::phoneContactDataSummary)
		val selectedContacts =
			if (mode() == PhoneContactCollectionMode.SELECTED) {
				withDb(MirrorDb::phoneContactSelectedSummaries).map { PhoneContactSummary(it.contactId, it.displayName) }
			} else emptyList()
		return PhoneContactAccessState(
			readGranted = hasReadPermission(),
			writeGranted = hasWritePermission(),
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
		configurationGeneration.incrementAndGet()
		val approvedFields = effectiveFields(mode, fields)
		if (!commitPreferences {
			putBoolean(KEY_CONSENTED, true)
			putBoolean(KEY_ENABLED, true)
			putString(KEY_MODE, mode.wireName)
			putStringSet(KEY_FIELDS, approvedFields.mapTo(mutableSetOf(), PhoneContactField::wireName))
			remove(KEY_LAST_ERROR)
			putBoolean(KEY_SUSPENDED, false)
			putBoolean(KEY_FORCE_FULL, true)
		}) return providerFailure(IllegalStateException("Contact settings could not be saved locally"))
		val queued = withDb { it.configurePhoneContacts(mode.wireName, approvedFields.mapTo(mutableSetOf(), PhoneContactField::wireName)) }
		if (!queued) return providerFailure(IllegalStateException("Contact settings could not be queued"))
		nudge()
		return PhoneContactSyncResult.QUEUED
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
		configurationGeneration.incrementAndGet()
		val expectedProviderFingerprint = withDb {
			it.phoneContactMutationTarget(selected.contactId)?.takeIf(MirrorDb.PhoneContactMutationTarget::included)?.providerFingerprint
		}
		if (!withDb { it.setPhoneContactSelected(selected.contactId, true) }) {
			return providerFailure(IllegalStateException("Contact selection could not be saved locally"))
		}
		if (!commitPreferences {
			putBoolean(KEY_CONSENTED, true)
			putBoolean(KEY_ENABLED, true)
			putString(KEY_MODE, PhoneContactCollectionMode.SELECTED.wireName)
			remove(KEY_LAST_ERROR)
			putBoolean(KEY_SUSPENDED, false)
		}) return providerFailure(IllegalStateException("Contact selection could not be saved locally"))
		return queueIncremental(listOf(selected.toSnapshotRecord(expectedProviderFingerprint)), emptyList())
	}

	fun removeSelectedContact(contactId: String): PhoneContactSyncResult {
		val selected = withDb(MirrorDb::phoneContactSelectedSummaries).any { it.contactId == contactId }
		if (!selected) return PhoneContactSyncResult.UNCHANGED
		configurationGeneration.incrementAndGet()
		val queued = withDb { it.removePhoneContactSelection(contactId) }
		if (!queued) return providerFailure(IllegalStateException("Contact removal could not be queued locally"))
		commitPreferences { putLong(KEY_LAST_COLLECTED_AT, System.currentTimeMillis()); remove(KEY_LAST_ERROR) }
		nudge()
		return PhoneContactSyncResult.QUEUED
	}

	internal fun reconcileCreatedContact(
		uri: Uri,
		db: MirrorDb,
	): PhoneContactSyncResult {
		configurationGeneration.incrementAndGet()
		if (mode() != PhoneContactCollectionMode.SELECTED) return reconcile(db)
		val selected = runCatching { collectSelectedUri(uri, fields()) }.getOrElse { return providerFailure(it) }
			?: return providerFailure(IllegalStateException("The created Android contact is unavailable"))
		if (!db.setPhoneContactSelected(selected.contactId, true)) {
			return providerFailure(IllegalStateException("Created contact selection could not be saved locally"))
		}
		return queueIncremental(listOf(selected.toSnapshotRecord()), emptyList(), db)
	}

	/**
	 * Reconcile provider edits. Runtime permission revocation silently pauses this
	 * domain while the authoritative server copy remains available.
	 */
	fun reconcile(db: MirrorDb? = null): PhoneContactSyncResult {
		if (!preferences.getBoolean(KEY_CONSENTED, false) || !preferences.getBoolean(KEY_ENABLED, false)) {
			return PhoneContactSyncResult.UNCHANGED
		}
		if (!hasReadPermission()) {
			commitPreferences { putBoolean(KEY_SUSPENDED, true) }
			return PhoneContactSyncResult.UNCHANGED
		}
		if (!commitPreferences { putBoolean(KEY_SUSPENDED, false) }) return PhoneContactSyncResult.PROVIDER_UNAVAILABLE
		val generation = configurationGeneration.get()
		val mode = mode()
		val fields = fields()
		val forceFull = preferences.getBoolean(KEY_FORCE_FULL, false)
		val result = if (forceFull) collectAndQueue(mode, fields, generation, db) else collectIncremental(mode, fields, generation, db)
		if (
			configurationGeneration.get() == generation &&
			(result == PhoneContactSyncResult.QUEUED || result == PhoneContactSyncResult.UNCHANGED)
		) {
			commitPreferences { putBoolean(KEY_FORCE_FULL, false) }
		}
		return result
	}

	fun disable(): PhoneContactSyncResult {
		configurationGeneration.incrementAndGet()
		val queued =
			withDb { db -> db.disablePhoneContacts(mode().wireName, fields().mapTo(mutableSetOf(), PhoneContactField::wireName)) }
		if (!queued) return PhoneContactSyncResult.PROVIDER_UNAVAILABLE
		val saved = commitPreferences { putBoolean(KEY_ENABLED, false); putBoolean(KEY_SUSPENDED, false) }
		nudge()
		return if (saved) PhoneContactSyncResult.QUEUED else PhoneContactSyncResult.PROVIDER_UNAVAILABLE
	}

	fun deleteData(): PhoneContactSyncResult {
		configurationGeneration.incrementAndGet()
		val queued = withDb { it.purgePhoneContacts() }
		if (!queued) return PhoneContactSyncResult.PROVIDER_UNAVAILABLE
		val saved = commitPreferences { clear() }
		nudge()
		return if (saved) PhoneContactSyncResult.QUEUED else PhoneContactSyncResult.PROVIDER_UNAVAILABLE
	}

	fun retryFailedChanges(): Int {
		configurationGeneration.incrementAndGet()
		val retried = withDb(MirrorDb::retryFailedPhoneContactOutbox)
		if (retried > 0) nudge()
		return retried
	}

	internal fun invalidateRunningReconciliation() {
		configurationGeneration.incrementAndGet()
	}

	fun markSynced(at: Long = System.currentTimeMillis()) {
		require(at > 0)
		commitPreferences { putLong(KEY_LAST_SYNCED_AT, at); remove(KEY_LAST_ERROR) }
	}

	private fun collectAndQueue(
		mode: PhoneContactCollectionMode,
		fields: Set<PhoneContactField>,
		generation: Long = configurationGeneration.get(),
		db: MirrorDb? = null,
	): PhoneContactSyncResult {
		if (db == null) return withDb { collectAndQueue(mode, fields, generation, it) }
		return runCatching {
			queueSnapshot(mode, fields, snapshotRecords(mode, fields, generation, db).asIterable(), db)
		}.getOrElse { if (configurationGeneration.get() != generation) PhoneContactSyncResult.UNCHANGED else providerFailure(it) }
	}

	private fun collectIncremental(
		mode: PhoneContactCollectionMode,
		fields: Set<PhoneContactField>,
		generation: Long = configurationGeneration.get(),
		db: MirrorDb? = null,
	): PhoneContactSyncResult {
		if (db == null) return withDb { collectIncremental(mode, fields, generation, it) }
		return runCatching {
			val states = db.phoneContactProviderStates()
			val included = states.filter(MirrorDb.PhoneContactProviderState::included)
			val headers =
				when (mode) {
					PhoneContactCollectionMode.ALL -> queryHeaders()
					PhoneContactCollectionMode.SELECTED -> selectedHeaders(db)
				}
			val stateByDigest = states.associateBy(MirrorDb.PhoneContactProviderState::providerKeyHash).toMutableMap()
			val headerDigests = headers.map { it.providerIdentity.sha256() }.toSet()
			val unmatchedDigests = headerDigests.filterNot(stateByDigest::containsKey).toSet()
			for (state in included.filter { it.providerKeyHash !in headerDigests }) {
				val current = ContactsContract.Contacts.lookupContact(appContext.contentResolver, Uri.parse(state.providerReference))
					?: continue
				val currentHeader = queryHeader(current) ?: continue
				val digest = currentHeader.providerIdentity.sha256()
				if (digest in unmatchedDigests && db.rebindPhoneContactProvider(state.contactId, currentHeader.providerReference, currentHeader.providerIdentity)) {
					stateByDigest[digest] = state
				}
			}
			val matchedStates = headers.associateWith { header -> stateByDigest[header.providerIdentity.sha256()] }
			val expectedByContactId = matchedStates.values.filterNotNull().filter { it.included }
				.associate { it.contactId to it.providerFingerprint }
			val changedHeaders = headers.filter { header ->
				val state = matchedStates[header]
				state == null ||
					!state.included ||
					state.sourceUpdatedAt != header.sourceUpdatedAt ||
					state.providerFingerprint != phoneContactProviderFingerprint(
						header.providerIdentity,
						header.sourceUpdatedAt,
						header.rawContactIds,
						header.dataVersions,
					)
			}
			val presentContactIds = matchedStates.values.filterNotNull().mapTo(mutableSetOf(), MirrorDb.PhoneContactProviderState::contactId)
			val removals = included.filter { it.contactId !in presentContactIds }.map {
				MirrorDb.PhoneContactRemoval(it.contactId, checkNotNull(it.providerFingerprint) { "Contact revision is missing" })
			}
			if (changedHeaders.isEmpty() && removals.isEmpty()) return PhoneContactSyncResult.UNCHANGED
			val upserts = changedHeaders.asSequence().chunked(CONTACT_PAYLOAD_CHUNK).flatMap { headers ->
				payloads(
					headers,
					queryData(headers.map(PhoneContactHeader::providerContactId), fields),
					fields,
					db,
				).asSequence().map { payload -> payload.toSnapshotRecord(expectedByContactId[payload.contactId]) }
			} + sequence {
				check(configurationGeneration.get() == generation) { "Contact configuration changed during reconciliation" }
			}
			queueIncremental(upserts.asIterable(), removals, db)
		}.getOrElse { if (configurationGeneration.get() != generation) PhoneContactSyncResult.UNCHANGED else providerFailure(it) }
	}

	private fun snapshotRecords(
		mode: PhoneContactCollectionMode,
		fields: Set<PhoneContactField>,
		generation: Long,
		db: MirrorDb,
	): Sequence<MirrorDb.PhoneContactSnapshotRecord> = sequence {
		val headers =
			when (mode) {
				PhoneContactCollectionMode.ALL -> queryBasicHeaders()
				PhoneContactCollectionMode.SELECTED -> selectedHeaders(db)
			}
		for (basicHeaders in headers.chunked(CONTACT_PAYLOAD_CHUNK)) {
			val revisedHeaders =
				if (mode == PhoneContactCollectionMode.ALL) attachProviderRevision(basicHeaders) else basicHeaders
			yieldAll(
				payloads(
					revisedHeaders,
					queryData(revisedHeaders.map(PhoneContactHeader::providerContactId), fields),
					fields,
					db,
				).asSequence().map(PhoneContactPayload::toSnapshotRecord),
			)
		}
		check(configurationGeneration.get() == generation) { "Contact configuration changed during reconciliation" }
	}

	private fun selectedHeaders(db: MirrorDb): List<PhoneContactHeader> =
		db.phoneContactSelectedReferences().mapNotNull { selected ->
			val current =
				ContactsContract.Contacts.lookupContact(appContext.contentResolver, Uri.parse(selected.providerReference))
					?: return@mapNotNull null
			queryHeader(current)?.also { header ->
				db.rebindPhoneContactProvider(selected.contactId, header.providerReference, header.providerIdentity)
			}
		}

	private fun collectSelectedUri(
		uri: Uri,
		fields: Set<PhoneContactField>,
	): PhoneContactPayload? {
		val header = queryHeader(uri) ?: return null
		val rows = if (hasReadPermission()) queryData(listOf(header.providerContactId), fields) else emptyList()
		return payloads(listOf(header), rows, fields, db = null).single()
	}

	private fun payloads(
		headers: List<PhoneContactHeader>,
		rows: List<PhoneContactDataRow>,
		fields: Set<PhoneContactField>,
		db: MirrorDb?,
	): List<PhoneContactPayload> {
		val observedAt = System.currentTimeMillis().coerceAtLeast(1)
		return phoneContactPayloads(headers, rows, fields, observedAt) { header ->
			withDb(db) {
				it.phoneContactId(
					header.providerReference,
					header.providerIdentity,
					now = observedAt,
				)
			}
		}
	}

	private fun queryHeaders(): List<PhoneContactHeader> {
		return attachProviderRevision(queryBasicHeaders())
	}

	private fun queryBasicHeaders(): List<PhoneContactHeader> {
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
			if (cursor.moveToFirst()) cursor.header()?.let { attachProviderRevision(listOf(it)).single() } else null
		}

	private fun attachProviderRevision(headers: List<PhoneContactHeader>): List<PhoneContactHeader> {
		if (headers.isEmpty()) return headers
		val rawIds = mutableMapOf<Long, MutableList<Long>>()
		val dataVersions = mutableMapOf<Long, MutableList<Pair<Long, Long>>>()
		for (ids in headers.map(PhoneContactHeader::providerContactId).distinct().chunked(PROVIDER_QUERY_CHUNK)) {
			val placeholders = ids.joinToString { "?" }
			appContext.contentResolver.query(
				ContactsContract.RawContacts.CONTENT_URI,
				arrayOf(ContactsContract.RawContacts.CONTACT_ID, ContactsContract.RawContacts._ID),
				"${ContactsContract.RawContacts.CONTACT_ID} IN ($placeholders) AND ${ContactsContract.RawContacts.DELETED} = 0",
				ids.map(Long::toString).toTypedArray(),
				ContactsContract.RawContacts._ID,
			)?.use { cursor ->
				while (cursor.moveToNext()) rawIds.getOrPut(cursor.getLong(0), ::mutableListOf).add(cursor.getLong(1))
			} ?: error("Android's contact provider returned no raw-contact cursor")
			appContext.contentResolver.query(
				ContactsContract.Data.CONTENT_URI,
				arrayOf(ContactsContract.Data.CONTACT_ID, ContactsContract.Data._ID, ContactsContract.Data.DATA_VERSION),
				"${ContactsContract.Data.CONTACT_ID} IN ($placeholders)",
				ids.map(Long::toString).toTypedArray(),
				ContactsContract.Data._ID,
			)?.use { cursor ->
				while (cursor.moveToNext()) dataVersions.getOrPut(cursor.getLong(0), ::mutableListOf).add(cursor.getLong(1) to cursor.getLong(2))
			} ?: error("Android's contact provider returned no contact-data revision cursor")
		}
		return headers.map {
			it.copy(
				rawContactIds = rawIds[it.providerContactId].orEmpty(),
				dataVersions = dataVersions[it.providerContactId].orEmpty(),
			)
		}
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
		records: Iterable<MirrorDb.PhoneContactSnapshotRecord>,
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

	private fun queueIncremental(
		upserts: Iterable<MirrorDb.PhoneContactSnapshotRecord>,
		removals: List<MirrorDb.PhoneContactRemoval>,
		db: MirrorDb? = null,
	): PhoneContactSyncResult {
		val queued = withDb(db) { it.enqueuePhoneContactChanges(upserts, removals) }
		if (!queued) {
			return providerFailure(IllegalStateException("Contact change could not be queued locally"))
		}
		commitPreferences {
			putLong(KEY_LAST_COLLECTED_AT, System.currentTimeMillis())
			remove(KEY_LAST_ERROR)
		}
		if (queued) nudge()
		return if (queued) PhoneContactSyncResult.QUEUED else PhoneContactSyncResult.UNCHANGED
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
		val configurationGeneration = AtomicLong()
		const val PREFERENCES = "phone_contact_access"
		const val KEY_CONSENTED = "consented"
		const val KEY_ENABLED = "enabled"
		const val KEY_MODE = "mode"
		const val KEY_FIELDS = "fields"
		const val KEY_SUSPENDED = "suspended_for_permission"
		const val KEY_FORCE_FULL = "force_full_reconciliation"
		const val KEY_LAST_COLLECTED_AT = "last_collected_at"
		const val KEY_LAST_SYNCED_AT = "last_synced_at"
		const val KEY_LAST_ERROR = "last_error"
		const val PROVIDER_QUERY_CHUNK = 400
		const val CONTACT_PAYLOAD_CHUNK = 20
		val DEFAULT_FIELDS =
			setOf(
				PhoneContactField.NAMES,
				PhoneContactField.PHONE_NUMBERS,
				PhoneContactField.EMAIL_ADDRESSES,
				PhoneContactField.ORGANIZATIONS,
				PhoneContactField.BIRTHDAYS,
				PhoneContactField.RELATIONSHIPS,
				PhoneContactField.NOTES,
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

private fun PhoneContactPayload.toSnapshotRecord(expectedProviderFingerprint: String? = null): MirrorDb.PhoneContactSnapshotRecord =
	MirrorDb.PhoneContactSnapshotRecord(contactId, payload.toString(), sourceUpdatedAt, observedAt, expectedProviderFingerprint)

private fun String.sha256(): String =
	MessageDigest.getInstance("SHA-256").digest(toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
