package clara.app.system.contacts

import android.Manifest
import android.content.ContentProviderOperation
import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.ContactsContract
import android.telephony.PhoneNumberUtils
import androidx.core.content.ContextCompat
import clara.app.system.device.PhoneContactDraft
import clara.app.system.device.PhoneContactLabeledValue

/** Applies server-authorized contact mutations without replacing unrelated provider rows. */
internal class PhoneContactWriter(context: Context) {
	private val appContext = context.applicationContext
	private val resolver = appContext.contentResolver

	fun canWrite(): Boolean =
		ContextCompat.checkSelfPermission(appContext, Manifest.permission.WRITE_CONTACTS) == PackageManager.PERMISSION_GRANTED

	fun fingerprint(contactUri: Uri): String = snapshot(contactUri).fingerprint

	fun create(draft: PhoneContactDraft): Uri {
		check(canWrite()) { "Android contact write access is not granted" }
		val operations = arrayListOf<ContentProviderOperation>()
		operations += ContentProviderOperation.newInsert(ContactsContract.RawContacts.CONTENT_URI)
			.withValue(ContactsContract.RawContacts.ACCOUNT_NAME, null)
			.withValue(ContactsContract.RawContacts.ACCOUNT_TYPE, null)
			.build()
		appendCreateOperations(operations, draft)
		val rawUri = resolver.applyBatch(ContactsContract.AUTHORITY, operations).firstOrNull()?.uri
			?: error("Android did not create the contact")
		return ContactsContract.RawContacts.getContactLookupUri(resolver, rawUri)
			?: error("Android did not expose the created contact")
	}

	fun edit(contactUri: Uri, draft: PhoneContactDraft, expectedFingerprint: String): Uri {
		check(canWrite()) { "Android contact write access is not granted" }
		val contact = snapshot(contactUri)
		check(contact.fingerprint == expectedFingerprint) { "The contact changed after this edit was requested" }
		val writableRawIds = contact.rawContacts.filterNot(RawContact::readOnly).map(RawContact::id)
		if (writableRawIds.isEmpty()) error("The Android contact has no writable raw record")
		val targetRawId = contact.nameRawId?.takeIf(writableRawIds::contains) ?: writableRawIds.first()
		val rows = dataRows(contact.rawContacts.map(RawContact::id), draft.suppliedFields)
		val operations = arrayListOf<ContentProviderOperation>()
		appendEditOperations(operations, draft, contact, rows, targetRawId)
		if (operations.isNotEmpty()) {
			val current = snapshot(contact.resolvedUri)
			check(current.fingerprint == expectedFingerprint) {
				"The contact changed while this edit was being prepared"
			}
			resolver.applyBatch(ContactsContract.AUTHORITY, ArrayList(revisionAssertions(current) + operations))
		}
		return ContactsContract.Contacts.lookupContact(resolver, contact.resolvedUri) ?: contact.resolvedUri
	}

	fun delete(contactUri: Uri, expectedFingerprint: String) {
		check(canWrite()) { "Android contact write access is not granted" }
		val contact = snapshot(contactUri)
		check(contact.fingerprint == expectedFingerprint) { "The contact changed after deletion was requested" }
		if (contact.rawContacts.isEmpty()) error("The Android contact has no raw record")
		if (contact.rawContacts.any(RawContact::readOnly)) {
			error("The Android contact contains linked read-only data and was not deleted")
		}
		val current = snapshot(contact.resolvedUri)
		check(current.fingerprint == expectedFingerprint) {
			"The contact changed while deletion was being prepared"
		}
		val operations = revisionAssertions(current) + current.rawContacts.map { raw ->
			ContentProviderOperation.newDelete(ContentUris.withAppendedId(ContactsContract.RawContacts.CONTENT_URI, raw.id))
				.withExpectedCount(1)
				.build()
		}
		resolver.applyBatch(ContactsContract.AUTHORITY, ArrayList(operations))
	}

	private fun revisionAssertions(contact: ContactSnapshot): List<ContentProviderOperation> {
		val rawIds = contact.rawContacts.map(RawContact::id)
		val rawPlaceholders = rawIds.joinToString { "?" }
		return buildList {
			add(
				ContentProviderOperation.newAssertQuery(ContactsContract.Contacts.CONTENT_URI)
					.withSelection(
						"${ContactsContract.Contacts._ID} = ? AND ${ContactsContract.Contacts.LOOKUP_KEY} = ? AND ${ContactsContract.Contacts.CONTACT_LAST_UPDATED_TIMESTAMP} = ?",
						arrayOf(contact.contactId.toString(), contact.lookupKey, contact.updatedAt.toString()),
					)
					.withExpectedCount(1)
					.build(),
			)
			add(
				ContentProviderOperation.newAssertQuery(ContactsContract.RawContacts.CONTENT_URI)
					.withSelection(
						"${ContactsContract.RawContacts.CONTACT_ID} = ? AND ${ContactsContract.RawContacts.DELETED} = 0",
						arrayOf(contact.contactId.toString()),
					)
					.withExpectedCount(rawIds.size)
					.build(),
			)
			add(
				ContentProviderOperation.newAssertQuery(ContactsContract.RawContacts.CONTENT_URI)
					.withSelection(
						"${ContactsContract.RawContacts.CONTACT_ID} = ? AND ${ContactsContract.RawContacts.DELETED} = 0 AND ${ContactsContract.RawContacts._ID} IN ($rawPlaceholders)",
						(listOf(contact.contactId.toString()) + rawIds.map(Long::toString)).toTypedArray(),
					)
					.withExpectedCount(rawIds.size)
					.build(),
			)
			add(
				ContentProviderOperation.newAssertQuery(ContactsContract.Data.CONTENT_URI)
					.withSelection(
						"${ContactsContract.Data.RAW_CONTACT_ID} IN ($rawPlaceholders)",
						rawIds.map(Long::toString).toTypedArray(),
					)
					.withExpectedCount(contact.dataVersions.size)
					.build(),
			)
			for (chunk in contact.dataVersions.chunked(100)) {
				add(
					ContentProviderOperation.newAssertQuery(ContactsContract.Data.CONTENT_URI)
						.withSelection(
							chunk.joinToString(" OR ") { "(${ContactsContract.Data._ID} = ? AND ${ContactsContract.Data.DATA_VERSION} = ?)" },
							chunk.flatMap { listOf(it.first.toString(), it.second.toString()) }.toTypedArray(),
						)
						.withExpectedCount(chunk.size)
						.build(),
				)
			}
		}
	}

	private fun snapshot(contactUri: Uri): ContactSnapshot {
		val resolved = ContactsContract.Contacts.lookupContact(resolver, contactUri)
			?: error("The Android contact is no longer available")
		val header = resolver.query(
			resolved,
			arrayOf(
				ContactsContract.Contacts._ID,
				ContactsContract.Contacts.LOOKUP_KEY,
				ContactsContract.Contacts.CONTACT_LAST_UPDATED_TIMESTAMP,
				ContactsContract.Contacts.NAME_RAW_CONTACT_ID,
			),
			null,
			null,
			null,
		)?.use { cursor ->
			if (!cursor.moveToFirst()) null
			else ContactHeader(
				cursor.getLong(0),
				cursor.getString(1) ?: error("The Android contact has no lookup key"),
				cursor.getLong(2),
				if (cursor.isNull(3)) null else cursor.getLong(3),
			)
		} ?: error("Android's contact provider returned no contact")
		val rawContacts = rawContacts(header.contactId)
		val dataVersions = dataVersions(rawContacts.map(RawContact::id))
		return ContactSnapshot(
			resolved,
			header.contactId,
			header.lookupKey,
			header.updatedAt,
			header.nameRawId,
			rawContacts,
			dataVersions,
			phoneContactProviderFingerprint(header.lookupKey, header.updatedAt, rawContacts.map(RawContact::id), dataVersions),
		)
	}

	private fun dataVersions(rawContactIds: List<Long>): List<Pair<Long, Long>> {
		if (rawContactIds.isEmpty()) return emptyList()
		val placeholders = rawContactIds.joinToString { "?" }
		val result = mutableListOf<Pair<Long, Long>>()
		resolver.query(
			ContactsContract.Data.CONTENT_URI,
			arrayOf(ContactsContract.Data._ID, ContactsContract.Data.DATA_VERSION),
			"${ContactsContract.Data.RAW_CONTACT_ID} IN ($placeholders)",
			rawContactIds.map(Long::toString).toTypedArray(),
			ContactsContract.Data._ID,
		)?.use { cursor -> while (cursor.moveToNext()) result += cursor.getLong(0) to cursor.getLong(1) }
			?: error("Android's contact provider returned no contact-data revision cursor")
		return result
	}

	private fun rawContacts(contactId: Long): List<RawContact> {
		val result = mutableListOf<RawContact>()
		val writableAccountTypes = ContentResolver.getSyncAdapterTypes()
			.filter { it.authority == ContactsContract.AUTHORITY && it.supportsUploading() }
			.mapTo(mutableSetOf()) { it.accountType }
		resolver.query(
			ContactsContract.RawContacts.CONTENT_URI,
			arrayOf(ContactsContract.RawContacts._ID, ContactsContract.RawContacts.ACCOUNT_TYPE),
			"${ContactsContract.RawContacts.CONTACT_ID} = ? AND ${ContactsContract.RawContacts.DELETED} = 0",
			arrayOf(contactId.toString()),
			ContactsContract.RawContacts._ID,
		)?.use { cursor ->
			while (cursor.moveToNext()) {
				val accountType = if (cursor.isNull(1)) null else cursor.getString(1)
				result += RawContact(cursor.getLong(0), accountType != null && accountType !in writableAccountTypes)
			}
		} ?: error("Android's contact provider returned no raw-contact cursor")
		return result
	}

	private fun dataRows(rawContactIds: List<Long>, suppliedFields: Set<String>): List<DataRow> {
		val mimes = buildSet {
			if ("display_name" in suppliedFields) add(ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE)
			if ("phones" in suppliedFields) add(ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE)
			if ("emails" in suppliedFields) add(ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE)
			if ("organization" in suppliedFields || "job_title" in suppliedFields) add(ContactsContract.CommonDataKinds.Organization.CONTENT_ITEM_TYPE)
			if ("notes" in suppliedFields) add(ContactsContract.CommonDataKinds.Note.CONTENT_ITEM_TYPE)
			if ("birthday" in suppliedFields) add(ContactsContract.CommonDataKinds.Event.CONTENT_ITEM_TYPE)
			if ("relationships" in suppliedFields) add(ContactsContract.CommonDataKinds.Relation.CONTENT_ITEM_TYPE)
		}
		if (rawContactIds.isEmpty() || mimes.isEmpty()) return emptyList()
		val rawPlaceholders = rawContactIds.joinToString { "?" }
		val mimePlaceholders = mimes.joinToString { "?" }
		val result = mutableListOf<DataRow>()
		resolver.query(
			ContactsContract.Data.CONTENT_URI,
			arrayOf(
				ContactsContract.Data._ID,
				ContactsContract.Data.RAW_CONTACT_ID,
				ContactsContract.Data.MIMETYPE,
				ContactsContract.Data.DATA1,
				ContactsContract.Data.DATA2,
				ContactsContract.Data.DATA3,
				ContactsContract.Data.DATA4,
			),
			"${ContactsContract.Data.RAW_CONTACT_ID} IN ($rawPlaceholders) AND ${ContactsContract.Data.MIMETYPE} IN ($mimePlaceholders)",
			(rawContactIds.map(Long::toString) + mimes).toTypedArray(),
			"${ContactsContract.Data.IS_PRIMARY} DESC, ${ContactsContract.Data._ID}",
		)?.use { cursor ->
			while (cursor.moveToNext()) {
				result += DataRow(cursor.getLong(0), cursor.getLong(1), cursor.getString(2), cursor.getString(3), cursor.getString(4), cursor.getString(5), cursor.getString(6))
			}
		} ?: error("Android's contact provider returned no data cursor")
		return result
	}

	private fun appendCreateOperations(operations: ArrayList<ContentProviderOperation>, draft: PhoneContactDraft) {
		fun insert(mime: String, values: ContentProviderOperation.Builder.() -> Unit) {
			val builder = ContentProviderOperation.newInsert(ContactsContract.Data.CONTENT_URI)
				.withValueBackReference(ContactsContract.Data.RAW_CONTACT_ID, 0)
				.withValue(ContactsContract.Data.MIMETYPE, mime)
			builder.values()
			operations += builder.build()
		}
		draft.displayName?.let { name -> insert(ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE) { withValue(ContactsContract.CommonDataKinds.StructuredName.DISPLAY_NAME, name) } }
		for (phone in draft.phones) insertLabeled(ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE, phone, ContactsContract.CommonDataKinds.Phone.TYPE_OTHER, ::insert)
		for (email in draft.emails) insertLabeled(ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE, email, ContactsContract.CommonDataKinds.Email.TYPE_OTHER, ::insert)
		if (draft.organization != null || draft.jobTitle != null) insert(ContactsContract.CommonDataKinds.Organization.CONTENT_ITEM_TYPE) {
			draft.organization?.let { withValue(ContactsContract.CommonDataKinds.Organization.COMPANY, it) }
			draft.jobTitle?.let { withValue(ContactsContract.CommonDataKinds.Organization.TITLE, it) }
		}
		draft.notes?.let { note -> insert(ContactsContract.CommonDataKinds.Note.CONTENT_ITEM_TYPE) { withValue(ContactsContract.CommonDataKinds.Note.NOTE, note) } }
		draft.birthday?.let { value -> insert(ContactsContract.CommonDataKinds.Event.CONTENT_ITEM_TYPE) {
			withValue(ContactsContract.CommonDataKinds.Event.START_DATE, value)
			withValue(ContactsContract.CommonDataKinds.Event.TYPE, ContactsContract.CommonDataKinds.Event.TYPE_BIRTHDAY)
		} }
		for (relationship in draft.relationships) insertLabeled(
			ContactsContract.CommonDataKinds.Relation.CONTENT_ITEM_TYPE,
			PhoneContactLabeledValue(relationship.name, relationship.label),
			ContactsContract.CommonDataKinds.Relation.TYPE_CUSTOM,
			::insert,
		)
	}

	private fun appendEditOperations(
		operations: ArrayList<ContentProviderOperation>, draft: PhoneContactDraft, contact: ContactSnapshot,
		rows: List<DataRow>, targetRawId: Long,
	) {
		val writable = contact.rawContacts.filterNot(RawContact::readOnly).mapTo(mutableSetOf(), RawContact::id)
		fun requireWritable(row: DataRow) = check(row.rawContactId in writable) { "The requested contact data is read-only and was not changed" }
		fun insert(mime: String, values: ContentProviderOperation.Builder.() -> Unit) {
			val builder = ContentProviderOperation.newInsert(ContactsContract.Data.CONTENT_URI)
				.withValue(ContactsContract.Data.RAW_CONTACT_ID, targetRawId)
				.withValue(ContactsContract.Data.MIMETYPE, mime)
			builder.values()
			operations += builder.build()
		}
		fun update(row: DataRow, values: ContentValues) {
			requireWritable(row)
			operations += ContentProviderOperation.newUpdate(ContactsContract.Data.CONTENT_URI)
				.withSelection("${ContactsContract.Data._ID} = ?", arrayOf(row.id.toString()))
				.withValues(values).withExpectedCount(1).build()
		}
		fun delete(row: DataRow) {
			requireWritable(row)
			operations += ContentProviderOperation.newDelete(ContactsContract.Data.CONTENT_URI)
				.withSelection("${ContactsContract.Data._ID} = ?", arrayOf(row.id.toString()))
				.withExpectedCount(1).build()
		}

		if ("display_name" in draft.suppliedFields) {
			val names = rows.filter { it.mime == ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE }
			val row = names.firstOrNull { it.rawContactId == contact.nameRawId } ?: names.firstOrNull()
			if (row == null) draft.displayName?.let { name -> insert(ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE) { withValue(ContactsContract.CommonDataKinds.StructuredName.DISPLAY_NAME, name) } }
			else if (row.data1 != draft.displayName) update(row, ContentValues().apply {
				if (draft.displayName == null) {
					putNull(ContactsContract.CommonDataKinds.StructuredName.DISPLAY_NAME)
					putNull(ContactsContract.CommonDataKinds.StructuredName.GIVEN_NAME)
					putNull(ContactsContract.CommonDataKinds.StructuredName.FAMILY_NAME)
					putNull(ContactsContract.CommonDataKinds.StructuredName.MIDDLE_NAME)
					putNull(ContactsContract.CommonDataKinds.StructuredName.PREFIX)
					putNull(ContactsContract.CommonDataKinds.StructuredName.SUFFIX)
				} else put(ContactsContract.CommonDataKinds.StructuredName.DISPLAY_NAME, draft.displayName)
			})
		}
		if ("phones" in draft.suppliedFields) planLabeledRows(operations, rows, ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE, draft.phones, ContactsContract.CommonDataKinds.Phone.TYPE_OTHER, writable, targetRawId)
		if ("emails" in draft.suppliedFields) planLabeledRows(operations, rows, ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE, draft.emails, ContactsContract.CommonDataKinds.Email.TYPE_OTHER, writable, targetRawId)
		if ("relationships" in draft.suppliedFields) planLabeledRows(
			operations, rows, ContactsContract.CommonDataKinds.Relation.CONTENT_ITEM_TYPE,
			draft.relationships.map { PhoneContactLabeledValue(it.name, it.label) },
			ContactsContract.CommonDataKinds.Relation.TYPE_CUSTOM, writable, targetRawId,
		)
		if ("organization" in draft.suppliedFields || "job_title" in draft.suppliedFields) {
			val organizations = rows.filter { it.mime == ContactsContract.CommonDataKinds.Organization.CONTENT_ITEM_TYPE }
			check(organizations.size <= 1) { "This contact has multiple organizations, so the requested edit is ambiguous" }
			val row = organizations.singleOrNull()
			val values = ContentValues()
			if ("organization" in draft.suppliedFields) if (draft.organization == null) values.putNull(ContactsContract.CommonDataKinds.Organization.COMPANY) else values.put(ContactsContract.CommonDataKinds.Organization.COMPANY, draft.organization)
			if ("job_title" in draft.suppliedFields) if (draft.jobTitle == null) values.putNull(ContactsContract.CommonDataKinds.Organization.TITLE) else values.put(ContactsContract.CommonDataKinds.Organization.TITLE, draft.jobTitle)
			if (row == null) {
				if (values.valueSet().any { it.value != null }) insert(ContactsContract.CommonDataKinds.Organization.CONTENT_ITEM_TYPE) { withValues(values) }
			} else if (("organization" in draft.suppliedFields && row.data1 != draft.organization) || ("job_title" in draft.suppliedFields && row.data4 != draft.jobTitle)) update(row, values)
		}
		if ("notes" in draft.suppliedFields) {
			val notes = rows.filter { it.mime == ContactsContract.CommonDataKinds.Note.CONTENT_ITEM_TYPE }
			check(notes.size <= 1) { "This contact has multiple notes, so the requested edit is ambiguous" }
			val row = notes.singleOrNull()
			when {
				draft.notes == null && row != null -> delete(row)
				draft.notes != null && row == null -> insert(ContactsContract.CommonDataKinds.Note.CONTENT_ITEM_TYPE) { withValue(ContactsContract.CommonDataKinds.Note.NOTE, draft.notes) }
				draft.notes != null && row?.data1 != draft.notes -> update(row!!, ContentValues().apply { put(ContactsContract.CommonDataKinds.Note.NOTE, draft.notes) })
			}
		}
		if ("birthday" in draft.suppliedFields) {
			val birthdays = rows.filter { it.mime == ContactsContract.CommonDataKinds.Event.CONTENT_ITEM_TYPE && it.data2?.toIntOrNull() == ContactsContract.CommonDataKinds.Event.TYPE_BIRTHDAY }
			check(birthdays.size <= 1) { "This contact has multiple birthdays, so the requested edit is ambiguous" }
			val row = birthdays.singleOrNull()
			when {
				draft.birthday == null && row != null -> delete(row)
				draft.birthday != null && row == null -> insert(ContactsContract.CommonDataKinds.Event.CONTENT_ITEM_TYPE) {
					withValue(ContactsContract.CommonDataKinds.Event.START_DATE, draft.birthday)
					withValue(ContactsContract.CommonDataKinds.Event.TYPE, ContactsContract.CommonDataKinds.Event.TYPE_BIRTHDAY)
				}
				draft.birthday != null && row?.data1 != draft.birthday -> update(row!!, ContentValues().apply { put(ContactsContract.CommonDataKinds.Event.START_DATE, draft.birthday) })
			}
		}
	}

	private fun planLabeledRows(
		operations: ArrayList<ContentProviderOperation>, allRows: List<DataRow>, mime: String,
		desired: List<PhoneContactLabeledValue>, otherType: Int, writable: Set<Long>, targetRawId: Long,
	) {
		val unmatched = allRows.filter { it.mime == mime }.toMutableList()
		for (item in desired) {
			val exact = unmatched.firstOrNull { equivalentValue(mime, it.data1, item.value) && (item.label.isNullOrBlank() || it.data3 == item.label) }
			if (exact != null) {
				unmatched.remove(exact)
				continue
			}
			val sameValue = unmatched.firstOrNull { equivalentValue(mime, it.data1, item.value) }
			if (sameValue != null) {
				check(sameValue.rawContactId in writable) { "The requested contact data is read-only and was not changed" }
				operations += ContentProviderOperation.newUpdate(ContactsContract.Data.CONTENT_URI)
					.withSelection("${ContactsContract.Data._ID} = ?", arrayOf(sameValue.id.toString()))
					.withValue(ContactsContract.Data.DATA2, if (item.label.isNullOrBlank()) otherType else ContactsContract.CommonDataKinds.BaseTypes.TYPE_CUSTOM)
					.withValue(ContactsContract.Data.DATA3, item.label?.takeIf(String::isNotBlank))
					.withExpectedCount(1).build()
				unmatched.remove(sameValue)
			} else {
				operations += ContentProviderOperation.newInsert(ContactsContract.Data.CONTENT_URI)
					.withValue(ContactsContract.Data.RAW_CONTACT_ID, targetRawId)
					.withValue(ContactsContract.Data.MIMETYPE, mime)
					.withValue(ContactsContract.Data.DATA1, item.value)
					.withValue(ContactsContract.Data.DATA2, if (item.label.isNullOrBlank()) otherType else ContactsContract.CommonDataKinds.BaseTypes.TYPE_CUSTOM)
					.withValue(ContactsContract.Data.DATA3, item.label?.takeIf(String::isNotBlank))
					.build()
			}
		}
		if (desired.isEmpty()) {
			for (row in unmatched) {
				check(row.rawContactId in writable) { "The requested contact data is read-only and was not changed" }
				operations += ContentProviderOperation.newDelete(ContactsContract.Data.CONTENT_URI)
					.withSelection("${ContactsContract.Data._ID} = ?", arrayOf(row.id.toString()))
					.withExpectedCount(1).build()
			}
		}
	}

	private fun equivalentValue(mime: String, current: String?, requested: String): Boolean =
		when (mime) {
			ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE -> {
				val left = PhoneNumberUtils.normalizeNumber(current.orEmpty())
				val right = PhoneNumberUtils.normalizeNumber(requested)
				left.isNotEmpty() && left == right
			}
			ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE -> current.equals(requested, ignoreCase = true)
			else -> current == requested
		}

	private fun insertLabeled(
		mime: String, item: PhoneContactLabeledValue, otherType: Int,
		insert: (String, ContentProviderOperation.Builder.() -> Unit) -> Unit,
	) = insert(mime) {
		withValue(ContactsContract.Data.DATA1, item.value)
		withValue(ContactsContract.Data.DATA2, if (item.label.isNullOrBlank()) otherType else ContactsContract.CommonDataKinds.BaseTypes.TYPE_CUSTOM)
		item.label?.takeIf(String::isNotBlank)?.let { withValue(ContactsContract.Data.DATA3, it) }
	}

	private data class ContactHeader(val contactId: Long, val lookupKey: String, val updatedAt: Long, val nameRawId: Long?)
	private data class RawContact(val id: Long, val readOnly: Boolean)
	private data class ContactSnapshot(
		val resolvedUri: Uri,
		val contactId: Long,
		val lookupKey: String,
		val updatedAt: Long,
		val nameRawId: Long?,
		val rawContacts: List<RawContact>,
		val dataVersions: List<Pair<Long, Long>>,
		val fingerprint: String,
	)
	private data class DataRow(val id: Long, val rawContactId: Long, val mime: String, val data1: String?, val data2: String?, val data3: String?, val data4: String?)
}
