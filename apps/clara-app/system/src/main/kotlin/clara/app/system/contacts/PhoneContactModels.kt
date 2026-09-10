package clara.app.system.contacts

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.security.MessageDigest
import java.util.Base64

enum class PhoneContactField(
	val wireName: String,
) {
	NAMES("names"),
	PHONE_NUMBERS("phone_numbers"),
	EMAIL_ADDRESSES("email_addresses"),
	ORGANIZATIONS("organizations"),
	BIRTHDAYS("birthdays"),
	PHOTOS("photos"),
	RELATIONSHIPS("relationships"),
	NOTES("notes"),
	;

	companion object {
		fun fromWireName(value: String): PhoneContactField? = entries.firstOrNull { it.wireName == value }
	}
}

enum class PhoneContactCollectionMode(
	val wireName: String,
) {
	ALL("all"),
	SELECTED("selected"),
	;

	companion object {
		fun fromWireName(value: String?): PhoneContactCollectionMode =
			entries.firstOrNull { it.wireName == value } ?: SELECTED
	}
}

internal fun shouldObservePhoneContactProvider(
	consented: Boolean,
	enabled: Boolean,
	readGranted: Boolean,
): Boolean = consented && enabled && readGranted

internal data class PhoneContactHeader(
	val providerContactId: Long,
	val providerReference: String,
	val displayName: String,
	val sourceUpdatedAt: Long,
	val providerIdentity: String = providerReference,
	val rawContactIds: List<Long> = emptyList(),
	val dataVersions: List<Pair<Long, Long>> = emptyList(),
)

internal fun phoneContactProviderFingerprint(
	providerIdentity: String,
	sourceUpdatedAt: Long,
	rawContactIds: List<Long>,
	dataVersions: List<Pair<Long, Long>> = emptyList(),
): String =
	MessageDigest.getInstance("SHA-256")
		.digest(
			buildString {
				append(providerIdentity)
				append('\n')
				append(sourceUpdatedAt.coerceAtLeast(0))
				append('\n')
				append(rawContactIds.distinct().sorted().joinToString(","))
				append('\n')
				append(dataVersions.distinct().sortedWith(compareBy<Pair<Long, Long>> { it.first }.thenBy { it.second }).joinToString(",") { "${it.first}:${it.second}" })
			}.toByteArray(Charsets.UTF_8),
		)
		.joinToString("") { "%02x".format(it) }

internal data class PhoneContactDataRow(
	val providerContactId: Long,
	val mimeType: String,
	val values: Map<Int, String> = emptyMap(),
	val blob: ByteArray? = null,
	val isPrimary: Boolean = false,
)

internal object ContactMimeTypes {
	const val NAME = "vnd.android.cursor.item/name"
	const val PHONE = "vnd.android.cursor.item/phone_v2"
	const val EMAIL = "vnd.android.cursor.item/email_v2"
	const val ORGANIZATION = "vnd.android.cursor.item/organization"
	const val EVENT = "vnd.android.cursor.item/contact_event"
	const val PHOTO = "vnd.android.cursor.item/photo"
	const val RELATION = "vnd.android.cursor.item/relation"
	const val NOTE = "vnd.android.cursor.item/note"
}

internal data class PhoneContactPayload(
	val contactId: String,
	val payload: JsonObject,
	val sourceUpdatedAt: Long,
	val observedAt: Long,
)

/** Remove cached fields that are no longer approved before publishing a selected-contact snapshot. */
internal fun scopedPhoneContactPayload(
	payload: JsonObject,
	fields: Set<PhoneContactField>,
): JsonObject {
	val permitted =
		buildSet {
			addAll(REQUIRED_CONTACT_PROPERTIES)
			for (field in fields) CONTACT_PROPERTY_BY_FIELD[field]?.let(::add)
		}
	return JsonObject(payload.filterKeys(permitted::contains))
}

/** Pure provider-row to protocol conversion, kept independent from ContentResolver for exhaustive tests. */
internal fun phoneContactPayloads(
	headers: List<PhoneContactHeader>,
	rows: List<PhoneContactDataRow>,
	fields: Set<PhoneContactField>,
	observedAt: Long,
	contactId: (PhoneContactHeader) -> String,
): List<PhoneContactPayload> {
	require(observedAt > 0)
	val rowsByContact = rows.groupBy(PhoneContactDataRow::providerContactId)
	return headers.map { header ->
		val id = contactId(header)
		val contactRows = rowsByContact[header.providerContactId].orEmpty()
		val payload =
			buildJsonObject {
				put("id", id)
				put("schemaVersion", 1)
				put(
					"providerFingerprint",
					phoneContactProviderFingerprint(header.providerIdentity, header.sourceUpdatedAt, header.rawContactIds, header.dataVersions),
				)
				put("displayName", header.displayName.trim().ifBlank { "Unnamed contact" })
				put("sourceUpdatedAt", header.sourceUpdatedAt.coerceAtLeast(0))
				put("observedAt", observedAt)
				if (PhoneContactField.NAMES in fields) put("name", contactName(contactRows))
				if (PhoneContactField.PHONE_NUMBERS in fields) put("phones", contactPhones(contactRows))
				if (PhoneContactField.EMAIL_ADDRESSES in fields) put("emails", contactEmails(contactRows))
				if (PhoneContactField.ORGANIZATIONS in fields) put("organizations", contactOrganizations(contactRows))
				if (PhoneContactField.BIRTHDAYS in fields) put("birthdays", contactBirthdays(contactRows))
				if (PhoneContactField.PHOTOS in fields) contactPhoto(contactRows)?.let { put("photo", it) }
				if (PhoneContactField.RELATIONSHIPS in fields) put("relationships", contactRelationships(contactRows))
				if (PhoneContactField.NOTES in fields) put("notes", contactNotes(contactRows))
			}
		PhoneContactPayload(id, payload, header.sourceUpdatedAt.coerceAtLeast(0), observedAt)
	}
}

internal fun requestedContactMimeTypes(fields: Set<PhoneContactField>): Set<String> =
	buildSet {
		if (PhoneContactField.NAMES in fields) add(ContactMimeTypes.NAME)
		if (PhoneContactField.PHONE_NUMBERS in fields) add(ContactMimeTypes.PHONE)
		if (PhoneContactField.EMAIL_ADDRESSES in fields) add(ContactMimeTypes.EMAIL)
		if (PhoneContactField.ORGANIZATIONS in fields) add(ContactMimeTypes.ORGANIZATION)
		if (PhoneContactField.BIRTHDAYS in fields) add(ContactMimeTypes.EVENT)
		if (PhoneContactField.PHOTOS in fields) add(ContactMimeTypes.PHOTO)
		if (PhoneContactField.RELATIONSHIPS in fields) add(ContactMimeTypes.RELATION)
		if (PhoneContactField.NOTES in fields) add(ContactMimeTypes.NOTE)
	}

private fun contactNotes(rows: List<PhoneContactDataRow>): String =
	rows.asSequence()
		.filter { it.mimeType == ContactMimeTypes.NOTE }
		.mapNotNull { it.values[1] }
		.distinct()
		.joinToString("\n")

private fun contactName(rows: List<PhoneContactDataRow>): JsonObject {
	val row = rows.firstOrNull { it.mimeType == ContactMimeTypes.NAME } ?: return JsonObject(emptyMap())
	return buildJsonObject {
		putClean("prefix", row.values[4])
		putClean("given", row.values[2])
		putClean("middle", row.values[5])
		putClean("family", row.values[3])
		putClean("suffix", row.values[6])
		val phonetic = listOf(row.values[7], row.values[8], row.values[9]).cleanJoin()
		putClean("phonetic", phonetic)
	}
}

private fun contactPhones(rows: List<PhoneContactDataRow>): JsonArray =
	JsonArray(
		rows.filter { it.mimeType == ContactMimeTypes.PHONE }.mapNotNull { row ->
			val number = row.values[1].clean() ?: return@mapNotNull null
			buildJsonObject {
				put("number", number)
				putClean("normalizedNumber", row.values[4])
				putTypeAndLabel(row)
				put("isPrimary", row.isPrimary)
			}
		},
	)

private fun contactEmails(rows: List<PhoneContactDataRow>): JsonArray =
	JsonArray(
		rows.filter { it.mimeType == ContactMimeTypes.EMAIL }.mapNotNull { row ->
			val address = row.values[1].clean() ?: return@mapNotNull null
			buildJsonObject {
				put("address", address)
				putTypeAndLabel(row)
				put("isPrimary", row.isPrimary)
			}
		},
	)

private fun contactOrganizations(rows: List<PhoneContactDataRow>): JsonArray =
	JsonArray(
		rows.filter { it.mimeType == ContactMimeTypes.ORGANIZATION }.mapNotNull { row ->
			val values =
				buildJsonObject {
					putClean("company", row.values[1])
					putClean("title", row.values[4])
					putClean("department", row.values[5])
					putClean("label", row.values[3])
				}
			values.takeIf { it.isNotEmpty() }
		},
	)

private fun contactBirthdays(rows: List<PhoneContactDataRow>): JsonArray =
	JsonArray(
		rows.filter { it.mimeType == ContactMimeTypes.EVENT && it.values[2]?.toIntOrNull() == 3 }.mapNotNull { row ->
			val date = row.values[1].clean()?.takeIf { BIRTHDAY.matches(it) } ?: return@mapNotNull null
			buildJsonObject {
				put("date", date)
				putClean("label", row.values[3])
			}
		},
	)

private fun contactPhoto(rows: List<PhoneContactDataRow>): JsonObject? {
	val bytes =
		rows
			.asSequence()
			.filter { it.mimeType == ContactMimeTypes.PHOTO }
			.sortedByDescending { it.isPrimary }
			.mapNotNull(PhoneContactDataRow::blob)
			.firstOrNull { it.isNotEmpty() && it.size <= MAX_PHOTO_BYTES }
			?: return null
	val mimeType =
		when {
			bytes.startsWith(0x89, 0x50, 0x4e, 0x47) -> "image/png"
			bytes.startsWith(0x52, 0x49, 0x46, 0x46) && bytes.size > 11 && bytes.copyOfRange(8, 12).contentEquals("WEBP".toByteArray()) -> "image/webp"
			else -> "image/jpeg"
		}
	return buildJsonObject {
		put("mimeType", mimeType)
		put("sha256", bytes.sha256())
		put("dataBase64", Base64.getEncoder().encodeToString(bytes))
	}
}

private fun contactRelationships(rows: List<PhoneContactDataRow>): JsonArray =
	JsonArray(
		rows.filter { it.mimeType == ContactMimeTypes.RELATION }.mapNotNull { row ->
			val name = row.values[1].clean() ?: return@mapNotNull null
			buildJsonObject {
				put("name", name)
				putTypeAndLabel(row)
			}
		},
	)

private fun kotlinx.serialization.json.JsonObjectBuilder.putTypeAndLabel(row: PhoneContactDataRow) {
	row.values[2]?.toIntOrNull()?.takeIf { it >= 0 }?.let { put("type", it) }
	putClean("label", row.values[3])
}

private val REQUIRED_CONTACT_PROPERTIES =
	setOf("id", "schemaVersion", "providerFingerprint", "displayName", "sourceUpdatedAt", "observedAt")

private val CONTACT_PROPERTY_BY_FIELD =
	mapOf(
		PhoneContactField.NAMES to "name",
		PhoneContactField.PHONE_NUMBERS to "phones",
		PhoneContactField.EMAIL_ADDRESSES to "emails",
		PhoneContactField.ORGANIZATIONS to "organizations",
		PhoneContactField.BIRTHDAYS to "birthdays",
		PhoneContactField.PHOTOS to "photo",
		PhoneContactField.RELATIONSHIPS to "relationships",
		PhoneContactField.NOTES to "notes",
	)

private fun kotlinx.serialization.json.JsonObjectBuilder.putClean(
	name: String,
	value: String?,
) {
	value.clean()?.let { put(name, it) }
}

private fun String?.clean(): String? = this?.trim()?.takeIf(String::isNotEmpty)

private fun List<String?>.cleanJoin(): String? = mapNotNull { it.clean() }.joinToString(" ").takeIf(String::isNotEmpty)

private fun ByteArray.startsWith(vararg prefix: Int): Boolean =
	size >= prefix.size && prefix.indices.all { this[it].toInt() and 0xff == prefix[it] }

private fun ByteArray.sha256(): String =
	MessageDigest.getInstance("SHA-256").digest(this).joinToString("") { "%02x".format(it) }

private val BIRTHDAY = Regex("^(?:\\d{4}-|--)(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])$")
private const val MAX_PHOTO_BYTES = 128 * 1024
