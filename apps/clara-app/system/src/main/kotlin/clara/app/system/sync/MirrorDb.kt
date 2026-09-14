package clara.app.system.sync

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteDatabaseLockedException
import android.database.sqlite.SQLiteDiskIOException
import android.database.sqlite.SQLiteFullException
import android.database.sqlite.SQLiteOpenHelper
import android.util.Log
import clara.app.system.automation.AutomationAction
import clara.app.system.automation.AutomationActionKind
import clara.app.system.automation.AutomationLocalRunRecord
import clara.app.system.automation.AutomationLocalRunStatus
import clara.app.system.automation.AutomationLocalExecutionWorker
import clara.app.system.automation.AutomationLocalEvent
import clara.app.system.automation.AutomationLocalSchedulePlan
import clara.app.system.automation.AutomationRepository
import clara.app.system.automation.AutomationTriggerKind
import clara.app.system.automation.PhoneAutomationEvent
import clara.app.system.automation.PhoneAutomationEventKind
import clara.app.system.automation.coreAutomationTriggerEventId
import clara.app.system.automation.hasVerifiedLocalGrant
import clara.app.system.automation.localAutomationRunId
import clara.app.system.automation.matchesLocalEvent
import clara.app.system.automation.parseAutomationRules
import clara.app.system.automation.parseAutomationRuns
import clara.app.system.automation.planAutomationLocalSchedule
import clara.app.system.automation.toLocalAutomationEvent
import clara.app.system.data.ConflictAmendResult
import clara.app.system.identity.DeviceIdentity
import clara.app.system.security.SensitivePayloadCodec
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.Closeable
import java.security.MessageDigest
import java.util.UUID

data class AutomationLocalScheduleReconciliation(
	val previousAlarmAt: Long?,
	val nextAlarmAt: Long?,
	val queuedRuns: Int,
	val scheduledEvents: Int,
	val errors: List<String>,
)

data class AutomationLocalScheduledRow(
	val eventId: String,
	val ruleId: String,
	val triggerAt: Long,
	val payload: JsonObject,
)

data class ChatHistoryProjection(
	val idemKey: String,
	val sessionId: String,
	val removedIds: Set<String>,
	val outboxId: Long,
	val createdAt: Long,
	val ackedAt: Long?,
)

data class ChatHistoryCacheState(
	val started: Boolean,
	val complete: Boolean,
	val nextBeforeId: Long?,
)

private data class MessagePayloadChunk(
	val rowkey: String,
	val messageId: Long,
	val length: Int,
	val firstChunk: String,
)

enum class MirrorWriteFailure {
	BUSY,
	STORAGE_FULL,
	DISK_IO,
	REJECTED,
	UNKNOWN,
}

data class MirrorWriteResult(
	val committed: Boolean,
	val failure: MirrorWriteFailure? = null,
) {
	companion object {
		val SUCCESS = MirrorWriteResult(committed = true)
	}
}

/**
 * The app's encrypted working replica. Core remains authoritative; the UI
 * reads this last-confirmed cache plus durable optimistic events while Core is
 * unreachable, then replaces temporary truth with canonical sync results.
 *
 * Tables mirror the changelog entities 1:1 (rows stored as canonical JSON
 * under a stable `rowkey`), plus sync_state (per-entity cursors/versions)
 * and the outbox (pending writes). The UI never touches the network.
 *
 * rowkeys:
 *  - log entities:  "<entity>:<id>"
 *  - state entities: "<entity>:<hash-of-rowkey>"
 *
 * Deletes: log entities honor tombstones (delete row by rowkey); state
 * entities are snapshot-replaced per version change.
 */
class MirrorDb(
	context: Context,
) : Closeable {
	private val appContext = context.applicationContext
	private val sensitivePayloads = SensitivePayloadCodec(appContext)
	private val databaseLease = acquireDatabase(appContext, this)

	val readableDatabase: SQLiteDatabase
		get() = databaseLease.helper.readableDatabase

	val writableDatabase: SQLiteDatabase
		get() = databaseLease.helper.writableDatabase

	private fun configureDatabase(db: SQLiteDatabase) {
		db.setForeignKeyConstraintsEnabled(true)
	}

	private fun createDatabase(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE mirror (
				entity TEXT NOT NULL,
				rowkey TEXT NOT NULL,
				payload TEXT NOT NULL,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (entity, rowkey)
			)""",
		)
		db.execSQL(
			"""CREATE TABLE sync_state (
				entity TEXT PRIMARY KEY,
				kind TEXT NOT NULL,           -- 'log' | 'state'
				cursor_id INTEGER NOT NULL DEFAULT 0,
				cursor_del INTEGER NOT NULL DEFAULT 0,
				cursor_upd INTEGER NOT NULL DEFAULT 0,
				version TEXT
			)""",
		)
		db.execSQL(
			"""CREATE TABLE outbox (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				op TEXT NOT NULL,
				payload TEXT NOT NULL,
				idem_key TEXT NOT NULL UNIQUE,
				attempts INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL,
				last_error TEXT,
				status TEXT NOT NULL DEFAULT 'pending',
				retryable INTEGER NOT NULL DEFAULT 1,
				next_attempt_at INTEGER NOT NULL DEFAULT 0
			)""",
		)
		createV2Tables(db)
		createV4Tables(db)
		createV5Tables(db)
		createV6Tables(db)
		createV7Tables(db)
		createV8Tables(db)
		createV9Tables(db)
		createV10Tables(db)
		createV11Tables(db)
		createV12Tables(db)
		createV13Tables(db)
		createV14Tables(db)
		createV15Tables(db)
		createV16Tables(db)
		createV17Repairs(db)
		createV18Repairs(db)
		createV19Tables(db)
		createV20Tables(db)
		createV21Tables(db)
		createV22Tables(db)
		createV23Tables(db)
		createV24Tables(db)
		createV25Tables(db)
		createV26Tables(db)
		createV27Tables(db)
		createV28Tables(db)
		createV29Tables(db)
		createV30Tables(db)
	}

	private fun upgradeDatabase(
		db: SQLiteDatabase,
		oldVersion: Int,
		newVersion: Int,
	) {
		if (oldVersion < 2) {
			db.execSQL("ALTER TABLE outbox ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'")
			db.execSQL("ALTER TABLE outbox ADD COLUMN retryable INTEGER NOT NULL DEFAULT 1")
			db.execSQL("ALTER TABLE outbox ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0")
			createV2Tables(db)
		}
		if (oldVersion < 3) {
			db.execSQL("ALTER TABLE sync_state ADD COLUMN cursor_upd INTEGER NOT NULL DEFAULT 0")
		}
		if (oldVersion < 4) createV4Tables(db)
		if (oldVersion < 5) createV5Tables(db)
		if (oldVersion < 6) createV6Tables(db)
		if (oldVersion < 7) createV7Tables(db)
		if (oldVersion < 8) createV8Tables(db)
		if (oldVersion < 9) createV9Tables(db)
		if (oldVersion < 10) createV10Tables(db)
		if (oldVersion < 11) createV11Tables(db)
		if (oldVersion < 12) createV12Tables(db)
		if (oldVersion < 13) createV13Tables(db)
		if (oldVersion < 14) createV14Tables(db)
		if (oldVersion < 15) createV15Tables(db)
		if (oldVersion < 16) createV16Tables(db)
		if (oldVersion < 17) createV17Repairs(db)
		if (oldVersion < 18) createV18Repairs(db)
		if (oldVersion < 19) createV19Tables(db)
		if (oldVersion < 20) createV20Tables(db)
		if (oldVersion < 21) createV21Tables(db)
		if (oldVersion < 22) createV22Tables(db)
		if (oldVersion < 23) createV23Tables(db)
		if (oldVersion < 24) createV24Tables(db)
		if (oldVersion < 25) createV25Tables(db)
		if (oldVersion < 26) createV26Tables(db)
		if (oldVersion < 27) createV27Tables(db)
		if (oldVersion < 28) {
			createV28Tables(db)
			db.delete("maintenance_state", "maintenance_key = ?", arrayOf(LEGACY_CACHE_MAINTENANCE))
		}
		if (oldVersion < 29) createV29Tables(db)
		if (oldVersion < 30) createV30Tables(db)
	}

	private fun openDatabase(db: SQLiteDatabase) {
		if (!db.isReadOnly) {
			runLegacyCacheMaintenanceOnce(db)
		}
	}

	private fun runLegacyCacheMaintenanceOnce(db: SQLiteDatabase) {
		if (legacyCacheMaintenanceComplete(db)) return
		db.beginTransaction()
		try {
			if (!legacyCacheMaintenanceComplete(db)) {
				migrateSensitivePayloads(db)
				backfillMessageIndex(db)
				backfillChatHistoryProjections(db)
				db.insertOrThrow(
					"maintenance_state",
					null,
					ContentValues().apply {
						put("maintenance_key", LEGACY_CACHE_MAINTENANCE)
						put("completed_at", System.currentTimeMillis())
					},
				)
			}
			db.setTransactionSuccessful()
		} finally {
			db.endTransaction()
		}
	}

	private fun legacyCacheMaintenanceComplete(db: SQLiteDatabase): Boolean =
		db.query(
			"maintenance_state",
			arrayOf("maintenance_key"),
			"maintenance_key = ?",
			arrayOf(LEGACY_CACHE_MAINTENANCE),
			null,
			null,
			null,
		).use { it.moveToFirst() }

	private fun backfillMessageIndex(db: SQLiteDatabase) {
		val indexed =
			db.rawQuery("SELECT COUNT(*) FROM message_index", null).use { cursor ->
				cursor.moveToFirst()
				cursor.getLong(0)
			}
		val mirrored =
			db.rawQuery("SELECT COUNT(*) FROM mirror WHERE entity = 'messages'", null).use { cursor ->
				cursor.moveToFirst()
				cursor.getLong(0)
			}
		if (indexed == mirrored) return
		db.delete("message_index", null, null)
		val rowkeys = mutableListOf<String>()
		db.query("mirror", arrayOf("rowkey"), "entity = 'messages'", null, null, null, null).use { cursor ->
			while (cursor.moveToNext()) rowkeys += cursor.getString(0)
		}
		for (rowkey in rowkeys) {
			val stored = readTextInChunks(db, "mirror", "payload", "entity = ? AND rowkey = ?", arrayOf("messages", rowkey)) ?: continue
			indexMessageRow(db, rowkey, decodeMirrorPayload("messages", rowkey, stored))
		}
	}

	private fun backfillChatHistoryProjections(db: SQLiteDatabase) {
		val queued = mutableListOf<OutboxItem>()
		db.query(
			"outbox",
			arrayOf("id"),
			"op IN ('session.clear', 'session.replace')",
			null,
			null,
			null,
			"id",
		).use { cursor ->
			while (cursor.moveToNext()) readOutboxItemById(db, cursor.getLong(0))?.let(queued::add)
		}
		val missing =
			queued.filterNot { item ->
				db.query(
					"chat_history_projections",
					arrayOf("idem_key"),
					"idem_key = ?",
					arrayOf(item.idemKey),
					null,
					null,
					null,
					"1",
				).use { it.moveToFirst() }
			}
		if (missing.isEmpty()) return
		val messageIdsBySession = mutableMapOf<String, MutableSet<String>>()
		val messageRowkeys = mutableListOf<String>()
		db.query("mirror", arrayOf("rowkey"), "entity = 'messages'", null, null, null, null).use { cursor ->
			while (cursor.moveToNext()) messageRowkeys += cursor.getString(0)
		}
		for (rowkey in messageRowkeys) {
			val stored = readTextInChunks(db, "mirror", "payload", "entity = ? AND rowkey = ?", arrayOf("messages", rowkey)) ?: continue
			val row =
				runCatching { Json.parseToJsonElement(decodeMirrorPayload("messages", rowkey, stored)).jsonObject }
					.getOrNull()
					?: continue
			val sessionId = row["session_id"]?.jsonPrimitive?.content ?: continue
			val messageId = row["id"]?.jsonPrimitive?.content ?: continue
			messageIdsBySession.getOrPut(sessionId) { mutableSetOf() } += messageId
		}
		for (item in missing) {
			val payload = runCatching(item::payloadObject).getOrNull() ?: continue
			val sessionId = payload["sessionId"]?.jsonPrimitive?.content ?: continue
			val projection =
				sessionHistoryProjectionForMutation(item.op, payload)
					?: run {
						val retained =
							(payload[LOCAL_SESSION_RETAINED_IDS] as? JsonArray)
								?.mapNotNull { (it as? JsonPrimitive)?.content }
								?.toSet()
								.orEmpty()
						SessionHistoryProjectionMutation(
							sessionId,
							if (item.op == "session.clear") messageIdsBySession[sessionId].orEmpty() else messageIdsBySession[sessionId].orEmpty() - retained,
						)
					}
			insertChatHistoryProjection(db, item.idemKey, projection, item.createdAt)
		}
	}

	private fun migrateSensitivePayloads(db: SQLiteDatabase) {
		val prefixArgs = arrayOf(SensitivePayloadCodec.ENCODED_PREFIX.length.toString(), SensitivePayloadCodec.ENCODED_PREFIX)
		val mirrored = mutableListOf<Pair<String, String>>()
		db.query("mirror", arrayOf("entity", "rowkey"), "substr(payload, 1, ?) != ?", prefixArgs, null, null, null).use { cursor ->
			while (cursor.moveToNext()) {
				mirrored += cursor.getString(0) to cursor.getString(1)
			}
		}
		val records = mutableListOf<String>()
		db.query("phone_notification_records", arrayOf("record_id"), "substr(payload, 1, ?) != ?", prefixArgs, null, null, null).use { cursor ->
			while (cursor.moveToNext()) {
				records += cursor.getString(0)
			}
		}
		val queued = mutableListOf<String>()
		db.query("outbox", arrayOf("idem_key"), "substr(payload, 1, ?) != ?", prefixArgs, null, null, null).use { cursor ->
			while (cursor.moveToNext()) {
				queued += cursor.getString(0)
			}
		}
		if (mirrored.isEmpty() && records.isEmpty() && queued.isEmpty()) return
		for ((entity, rowkey) in mirrored) {
			val payload = readTextInChunks(db, "mirror", "payload", "entity = ? AND rowkey = ?", arrayOf(entity, rowkey)) ?: continue
			val values = ContentValues().apply { put("payload", encodeMirrorPayload(entity, rowkey, payload)) }
			db.update("mirror", values, "entity = ? AND rowkey = ?", arrayOf(entity, rowkey))
		}
		for (recordId in records) {
			val payload = readTextInChunks(db, "phone_notification_records", "payload", "record_id = ?", arrayOf(recordId)) ?: continue
			val values = ContentValues().apply { put("payload", sensitivePayloads.encode(recordPayloadScope(recordId), payload)) }
			db.update("phone_notification_records", values, "record_id = ?", arrayOf(recordId))
		}
		for (idemKey in queued) {
			val payload = readTextInChunks(db, "outbox", "payload", "idem_key = ?", arrayOf(idemKey)) ?: continue
			val values = ContentValues().apply { put("payload", sensitivePayloads.encode(outboxPayloadScope(idemKey), payload)) }
			db.update("outbox", values, "idem_key = ?", arrayOf(idemKey))
		}
	}

	private fun createV2Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS drafts (
				key TEXT PRIMARY KEY,
				payload TEXT NOT NULL,
				updated_at INTEGER NOT NULL
			)""",
		)
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS rpc_cache (
				method TEXT NOT NULL,
				cache_key TEXT NOT NULL,
				payload TEXT NOT NULL,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (method, cache_key)
			)""",
		)
		db.execSQL("CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox(status, next_attempt_at, id)")
	}

	private fun createV4Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS notification_delivery (
				notification_id INTEGER PRIMARY KEY,
				posted_at INTEGER NOT NULL,
				ack_queued INTEGER NOT NULL DEFAULT 0
			)""",
		)
	}

	private fun createV5Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS scheduled_reminders (
				reminder_key TEXT PRIMARY KEY,
				trigger_at INTEGER NOT NULL
			)""",
		)
	}

	private fun createV6Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS snoozed_reminders (
				reminder_key TEXT PRIMARY KEY,
				trigger_at INTEGER NOT NULL,
				payload TEXT NOT NULL
			)""",
		)
	}

	private fun createV7Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS phone_notification_sources (
				package_name TEXT NOT NULL,
				channel_id TEXT NOT NULL,
				app_name TEXT NOT NULL,
				channel_name TEXT,
				category TEXT,
				last_seen_at INTEGER NOT NULL,
				observed_count INTEGER NOT NULL DEFAULT 1,
				PRIMARY KEY (package_name, channel_id)
			)""",
		)
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS phone_notification_records (
				record_id TEXT PRIMARY KEY,
				notification_key TEXT NOT NULL,
				package_name TEXT NOT NULL,
				post_time INTEGER NOT NULL,
				active INTEGER NOT NULL DEFAULT 1,
				payload TEXT NOT NULL,
				updated_at INTEGER NOT NULL,
				UNIQUE (notification_key, post_time)
			)""",
		)
		db.execSQL(
			"CREATE INDEX IF NOT EXISTS idx_phone_notification_records_active ON phone_notification_records(active, updated_at)",
		)
	}

	private fun createV8Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS phone_notification_command_delivery (
				command_id TEXT PRIMARY KEY,
				status TEXT NOT NULL CHECK(status IN ('awaiting', 'processing', 'reported')),
				notification_id INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)""",
		)
	}

	private fun createV9Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS phone_device_command_delivery (
				command_id TEXT PRIMARY KEY,
				status TEXT NOT NULL CHECK(status IN ('awaiting', 'processing', 'reported')),
				notification_id INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)""",
		)
	}

	private fun createV10Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS phone_calendar_event_cache (
				provider_calendar_id TEXT NOT NULL,
				provider_event_id TEXT NOT NULL,
				etag TEXT NOT NULL,
				seen_generation INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (provider_calendar_id, provider_event_id)
			)""",
		)
		db.execSQL(
			"CREATE INDEX IF NOT EXISTS idx_phone_calendar_event_cache_seen ON phone_calendar_event_cache(provider_calendar_id, seen_generation)",
		)
	}

	private fun createV11Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS phone_calendar_link_delivery (
				link_id TEXT PRIMARY KEY,
				action TEXT NOT NULL CHECK(action IN ('create', 'update', 'delete')),
				desired_etag TEXT NOT NULL,
				status TEXT NOT NULL CHECK(status IN ('processing', 'reported')),
				updated_at INTEGER NOT NULL
			)""",
		)
	}

	private fun createV12Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS phone_contact_provider_map (
				contact_id TEXT PRIMARY KEY,
				provider_key_hash TEXT NOT NULL UNIQUE,
				provider_reference TEXT NOT NULL,
				source_updated_at INTEGER NOT NULL DEFAULT -1,
				display_name TEXT NOT NULL DEFAULT '',
				included INTEGER NOT NULL DEFAULT 0 CHECK(included IN (0, 1)),
				selected INTEGER NOT NULL DEFAULT 0 CHECK(selected IN (0, 1)),
				updated_at INTEGER NOT NULL
			)""",
		)
	}

	private fun createV29Tables(db: SQLiteDatabase) {
		val legacyCacheExists = tableExists(db, "phone_contact_cache")
		if (!tableHasColumn(db, "phone_contact_provider_map", "source_updated_at")) {
			db.execSQL("ALTER TABLE phone_contact_provider_map ADD COLUMN source_updated_at INTEGER NOT NULL DEFAULT -1")
		}
		if (!tableHasColumn(db, "phone_contact_provider_map", "display_name")) {
			db.execSQL("ALTER TABLE phone_contact_provider_map ADD COLUMN display_name TEXT NOT NULL DEFAULT ''")
		}
		if (!tableHasColumn(db, "phone_contact_provider_map", "included")) {
			db.execSQL("ALTER TABLE phone_contact_provider_map ADD COLUMN included INTEGER NOT NULL DEFAULT 0")
		}
		if (!tableHasColumn(db, "phone_contact_provider_map", "selected")) {
			db.execSQL("ALTER TABLE phone_contact_provider_map ADD COLUMN selected INTEGER NOT NULL DEFAULT 0")
		}
		if (legacyCacheExists) {
			db.execSQL(
				"UPDATE phone_contact_provider_map SET included = 1 WHERE contact_id IN (SELECT contact_id FROM phone_contact_cache)",
			)
			if (appContext.getSharedPreferences("phone_contact_access", Context.MODE_PRIVATE).getString("mode", null) == "selected") {
				db.execSQL(
					"UPDATE phone_contact_provider_map SET selected = 1 WHERE contact_id IN (SELECT contact_id FROM phone_contact_cache)",
				)
			}
			db.execSQL("DROP TABLE phone_contact_cache")
		}
	}

	private fun createV30Tables(db: SQLiteDatabase) {
		if (!tableHasColumn(db, "phone_contact_provider_map", "provider_fingerprint")) {
			db.execSQL("ALTER TABLE phone_contact_provider_map ADD COLUMN provider_fingerprint TEXT")
			appContext.getSharedPreferences(PHONE_CONTACT_PREFERENCES, Context.MODE_PRIVATE).edit()
				.putBoolean(PHONE_CONTACT_FORCE_FULL, true)
				.apply()
		}
	}

	private fun createV13Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS phone_context_observation_cache (
				observation_id TEXT PRIMARY KEY,
				kind TEXT NOT NULL CHECK(kind IN ('location', 'geofence', 'activity', 'device_state')),
				observed_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL,
				idem_key TEXT NOT NULL UNIQUE,
				payload TEXT NOT NULL
			)""",
		)
		db.execSQL(
			"CREATE INDEX IF NOT EXISTS idx_phone_context_observation_expiry ON phone_context_observation_cache(expires_at, observed_at)",
		)
	}

	private fun createV14Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS phone_context_place_pending (
				place_id TEXT PRIMARY KEY,
				deleted INTEGER NOT NULL CHECK(deleted IN (0, 1)),
				idem_key TEXT NOT NULL UNIQUE,
				payload TEXT NOT NULL,
				updated_at INTEGER NOT NULL
			)""",
		)
	}

	private fun createV15Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS phone_accessibility_runs (
				command_id TEXT PRIMARY KEY,
				fingerprint TEXT NOT NULL,
				status TEXT NOT NULL CHECK(status IN ('ready', 'running', 'stopped', 'failed', 'completed')),
				step_index INTEGER NOT NULL DEFAULT 0 CHECK(step_index >= 0),
				confirmed_at INTEGER,
				updated_at INTEGER NOT NULL
			)""",
		)
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS phone_accessibility_audit (
				event_id TEXT PRIMARY KEY,
				command_id TEXT NOT NULL,
				step_id TEXT,
				event_type TEXT NOT NULL,
				package_name TEXT,
				occurred_at INTEGER NOT NULL,
				payload TEXT NOT NULL
			)""",
		)
		db.execSQL(
			"CREATE INDEX IF NOT EXISTS idx_phone_accessibility_audit_command ON phone_accessibility_audit(command_id, occurred_at, event_id)",
		)
	}

	private fun createV16Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS phone_accessibility_reviews (
				command_id TEXT PRIMARY KEY,
				workflow_fingerprint TEXT NOT NULL,
				authority_fingerprint TEXT NOT NULL,
				reviewed_at INTEGER NOT NULL
			)""",
		)
	}

	/** Replays idempotent tombstones after legacy builds stored row ids as deletion cursors. */
	private fun createV17Repairs(db: SQLiteDatabase) {
		db.execSQL("UPDATE sync_state SET cursor_del = 0 WHERE entity IN ('messages', 'runs')")
	}

	/** Repairs notification receipts generated before the 64-character Pipe limit was enforced on Android. */
	private fun createV18Repairs(db: SQLiteDatabase) {
		val repairs = mutableListOf<Triple<Long, String, String>>()
		db.query(
			"outbox",
			arrayOf("id", "idem_key", "payload"),
			"op = 'notification.ack' AND idem_key LIKE 'notification-ack-batch-%' AND length(idem_key) > 64",
			null,
			null,
			null,
			null,
		).use { cursor ->
			while (cursor.moveToNext()) repairs += Triple(cursor.getLong(0), cursor.getString(1), cursor.getString(2))
		}
		for ((id, oldKey, storedPayload) in repairs) {
			val newKey = oldKey.take(64)
			val payload = sensitivePayloads.decode(outboxPayloadScope(oldKey), storedPayload)
			val values =
				ContentValues().apply {
					put("idem_key", newKey)
					put("payload", sensitivePayloads.encode(outboxPayloadScope(newKey), payload))
					put("attempts", 0)
					putNull("last_error")
					put("status", "pending")
					put("retryable", 1)
					put("next_attempt_at", 0)
				}
			check(db.update("outbox", values, "id = ?", arrayOf(id.toString())) == 1) { "Could not repair notification acknowledgement" }
		}
	}

	private fun createV19Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS automation_event_queue (
				event_id TEXT PRIMARY KEY,
				kind TEXT NOT NULL CHECK(kind IN ('notification', 'location', 'activity', 'charging', 'connectivity', 'health')),
				occurred_at INTEGER NOT NULL,
				observed_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL,
				retention_days INTEGER NOT NULL,
				batch_id TEXT,
				payload TEXT NOT NULL,
				created_at INTEGER NOT NULL
			)""",
		)
		db.execSQL(
			"CREATE INDEX IF NOT EXISTS idx_automation_event_queue_batch ON automation_event_queue(batch_id, occurred_at, event_id)",
		)
		db.execSQL(
			"CREATE INDEX IF NOT EXISTS idx_automation_event_queue_expiry ON automation_event_queue(expires_at, batch_id)",
		)
	}

	private fun createV20Tables(db: SQLiteDatabase) {
		if (!tableHasColumn(db, "automation_event_queue", "subject")) {
			db.execSQL("ALTER TABLE automation_event_queue ADD COLUMN subject TEXT")
		}
		db.execSQL("CREATE INDEX IF NOT EXISTS idx_automation_event_queue_subject ON automation_event_queue(kind, subject)")
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS automation_event_source_state (
				source_key TEXT PRIMARY KEY,
				kind TEXT NOT NULL CHECK(kind IN ('notification', 'location', 'activity', 'charging', 'connectivity', 'health')),
				subject TEXT,
				state_hash TEXT NOT NULL,
				expires_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)""",
		)
		db.execSQL(
			"CREATE INDEX IF NOT EXISTS idx_automation_event_source_expiry ON automation_event_source_state(expires_at)",
		)
	}

	private fun createV21Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS automation_local_runs (
				run_id TEXT PRIMARY KEY,
				grant_id TEXT NOT NULL,
				rule_id TEXT NOT NULL,
				rule_revision INTEGER NOT NULL,
				rule_digest TEXT NOT NULL,
				rule_name TEXT NOT NULL,
				trigger_event_id TEXT NOT NULL,
				trigger_kind TEXT NOT NULL,
				occurred_at INTEGER NOT NULL,
				trigger_payload TEXT NOT NULL,
				action_payload TEXT NOT NULL,
				status TEXT NOT NULL CHECK(status IN ('pending', 'executing', 'executed', 'failed', 'skipped')),
				created_at INTEGER NOT NULL,
				started_at INTEGER,
				completed_at INTEGER,
				result_payload TEXT,
				error TEXT,
				report_idem_key TEXT UNIQUE,
				reported_at INTEGER,
				retention_until INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				UNIQUE(rule_id, trigger_event_id)
			)""",
		)
		db.execSQL(
			"CREATE INDEX IF NOT EXISTS idx_automation_local_runs_work ON automation_local_runs(status, created_at, run_id)",
		)
		db.execSQL(
			"CREATE INDEX IF NOT EXISTS idx_automation_local_runs_retention ON automation_local_runs(reported_at, retention_until)",
		)
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS automation_local_schedule (
				event_id TEXT PRIMARY KEY,
				rule_id TEXT NOT NULL,
				grant_id TEXT NOT NULL,
				rule_revision INTEGER NOT NULL,
				rule_digest TEXT NOT NULL,
				trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('time', 'todo', 'calendar')),
				trigger_at INTEGER NOT NULL,
				trigger_payload TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)""",
		)
		db.execSQL(
			"CREATE INDEX IF NOT EXISTS idx_automation_local_schedule_due ON automation_local_schedule(trigger_at, event_id)",
		)
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS automation_local_schedule_state (
				id INTEGER PRIMARY KEY CHECK(id = 1),
				rescan_at INTEGER,
				next_alarm_at INTEGER,
				updated_at INTEGER NOT NULL
			)""",
		)
	}

	private fun createV22Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS local_entity_refs (
				entity TEXT NOT NULL CHECK(entity IN ('todos', 'events')),
				local_id INTEGER NOT NULL CHECK(local_id < 0),
				client_ref TEXT NOT NULL,
				create_payload TEXT NOT NULL,
				remote_id INTEGER,
				canonical_seen INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL,
				acked_at INTEGER,
				PRIMARY KEY (entity, local_id),
				UNIQUE (entity, client_ref)
			)""",
		)
		db.execSQL("CREATE INDEX IF NOT EXISTS idx_local_entity_refs_remote ON local_entity_refs(entity, remote_id)")
	}

	private fun createV23Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS local_rpc_entity_refs (
				entity TEXT NOT NULL CHECK(entity IN ('memory')),
				local_id TEXT NOT NULL,
				remote_id TEXT,
				created_at INTEGER NOT NULL,
				acked_at INTEGER,
				PRIMARY KEY (entity, local_id)
			)""",
		)
		db.execSQL("CREATE INDEX IF NOT EXISTS idx_local_rpc_entity_refs_remote ON local_rpc_entity_refs(entity, remote_id)")
	}

	private fun createV24Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE local_rpc_entity_refs_v24 (
				entity TEXT NOT NULL CHECK(entity IN ('memory', 'calendarLink')),
				local_id TEXT NOT NULL,
				remote_id TEXT,
				created_at INTEGER NOT NULL,
				acked_at INTEGER,
				PRIMARY KEY (entity, local_id)
			)""",
		)
		db.execSQL(
			"""INSERT INTO local_rpc_entity_refs_v24(entity, local_id, remote_id, created_at, acked_at)
			SELECT entity, local_id, remote_id, created_at, acked_at FROM local_rpc_entity_refs""",
		)
		db.execSQL("DROP TABLE local_rpc_entity_refs")
		db.execSQL("ALTER TABLE local_rpc_entity_refs_v24 RENAME TO local_rpc_entity_refs")
		db.execSQL("CREATE INDEX idx_local_rpc_entity_refs_remote ON local_rpc_entity_refs(entity, remote_id)")
	}

	private fun createV25Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS chat_history_projections (
				idem_key TEXT PRIMARY KEY,
				session_id TEXT NOT NULL,
				removed_ids TEXT NOT NULL,
				outbox_id INTEGER NOT NULL,
				created_at INTEGER NOT NULL,
				acked_at INTEGER
			)""",
		)
		db.execSQL("CREATE INDEX IF NOT EXISTS idx_chat_history_projections_session ON chat_history_projections(session_id, outbox_id)")
	}

	private fun createV26Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS message_index (
				rowkey TEXT PRIMARY KEY,
				session_hash TEXT NOT NULL,
				message_id INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			)""",
		)
		db.execSQL("CREATE INDEX IF NOT EXISTS idx_message_index_session ON message_index(session_hash, message_id)")
	}

	private fun createV27Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS chat_history_cache (
				session_hash TEXT PRIMARY KEY,
				complete INTEGER NOT NULL DEFAULT 0,
				next_before_id INTEGER,
				updated_at INTEGER NOT NULL
			)""",
		)
	}

	private fun createV28Tables(db: SQLiteDatabase) {
		db.execSQL(
			"""CREATE TABLE IF NOT EXISTS maintenance_state (
				maintenance_key TEXT PRIMARY KEY,
				completed_at INTEGER NOT NULL
			)""",
		)
	}

	private fun tableHasColumn(
		db: SQLiteDatabase,
		table: String,
		column: String,
	): Boolean =
		db.rawQuery("PRAGMA table_info($table)", null).use { cursor ->
			val name = cursor.getColumnIndexOrThrow("name")
			while (cursor.moveToNext()) if (cursor.getString(name) == column) return@use true
			false
		}

	private fun tableExists(
		db: SQLiteDatabase,
		table: String,
	): Boolean =
		db.query(
			"sqlite_master",
			arrayOf("name"),
			"type = 'table' AND name = ?",
			arrayOf(table),
			null,
			null,
			null,
		).use { it.moveToFirst() }

	// --- mirror rows ---------------------------------------------------------

	fun upsertRows(
		entity: String,
		rows: Map<String, String>,
	) {
		val now = System.currentTimeMillis()
		val prepared = rows.map { (rowkey, payload) -> Triple(rowkey, payload, encodeMirrorPayload(entity, rowkey, payload)) }
		val db = writableDatabase
		db.beginTransaction()
		try {
			for ((rowkey, payload, encodedPayload) in prepared) {
				val cv =
					ContentValues().apply {
						put("entity", entity)
						put("rowkey", rowkey)
						put("payload", encodedPayload)
						put("updated_at", now)
					}
				db.insertWithOnConflict("mirror", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
				if (entity == "messages") indexMessageRow(db, rowkey, payload)
			}
			db.setTransactionSuccessful()
		} finally {
			db.endTransaction()
		}
	}

	fun deleteRows(
		entity: String,
		rowkeys: List<String>,
	) {
		if (rowkeys.isEmpty()) return
		val db = writableDatabase
		db.beginTransaction()
		try {
			for (rk in rowkeys) {
				db.delete("mirror", "entity = ? AND rowkey = ?", arrayOf(entity, rk))
				if (entity == "messages") db.delete("message_index", "rowkey = ?", arrayOf(rk))
			}
			db.setTransactionSuccessful()
		} finally {
			db.endTransaction()
		}
	}

	/** Replace one state-class entity atomically (no crash-visible empty gap). */
	fun replaceRows(
		entity: String,
		rows: Map<String, String>,
	) {
		val now = System.currentTimeMillis()
		val prepared = rows.map { (rowkey, payload) -> Triple(rowkey, payload, encodeMirrorPayload(entity, rowkey, payload)) }
		val db = writableDatabase
		db.beginTransaction()
		try {
			db.delete("mirror", "entity = ?", arrayOf(entity))
			if (entity == "messages") db.delete("message_index", null, null)
			for ((rowkey, payload, encodedPayload) in prepared) {
				val values =
					ContentValues().apply {
						put("entity", entity)
						put("rowkey", rowkey)
						put("payload", encodedPayload)
						put("updated_at", now)
					}
				db.insertOrThrow("mirror", null, values)
				if (entity == "messages") indexMessageRow(db, rowkey, payload)
			}
			db.setTransactionSuccessful()
		} finally {
			db.endTransaction()
		}
	}

	/**
	 * Publish a verified command snapshot and queue Core receipt acknowledgements
	 * in one transaction. Results queued by command handling therefore always
	 * follow their durable receipt row in outbox order.
	 */
	fun replaceDeviceCommandRowsAndQueueAcks(
		rows: Map<String, String>,
		now: Long = System.currentTimeMillis(),
	): Int {
		require(now > 0)
		val prepared =
			rows.map { (rowkey, payload) ->
				val value = Json.parseToJsonElement(payload).jsonObject
				val id = value["id"]?.jsonPrimitive?.content?.lowercase()?.takeIf(UUID_PATTERN::matches)
					?: throw IllegalArgumentException("Invalid device command id")
				require(rowkey == "deviceCommands:$id") { "Device command row key does not match its id" }
				Triple(rowkey, encodeMirrorPayload("deviceCommands", rowkey, payload), id)
			}
		val database = writableDatabase
		database.beginTransaction()
		try {
			database.delete("mirror", "entity = ?", arrayOf("deviceCommands"))
			for ((rowkey, encodedPayload) in prepared) {
				val values =
					ContentValues().apply {
						put("entity", "deviceCommands")
						put("rowkey", rowkey)
						put("payload", encodedPayload)
						put("updated_at", now)
					}
				database.insertOrThrow("mirror", null, values)
			}
			var queued = 0
			for ((_, _, id) in prepared) {
				val idemKey = "device-command-ack-$id"
				val payload = buildJsonObject { put("id", id) }
				val values =
					ContentValues().apply {
						put("op", "phone.device.command.ack")
						put("payload", encodeOutboxPayload("phone.device.command.ack", idemKey, payload.toString()))
						put("idem_key", idemKey)
						put("created_at", now)
					}
				if (database.insertWithOnConflict("outbox", null, values, SQLiteDatabase.CONFLICT_IGNORE) != -1L) {
					queued += 1
				}
			}
			database.setTransactionSuccessful()
			return queued
		} finally {
			database.endTransaction()
		}
	}

	fun rows(entity: String): Map<String, String> {
		val out = LinkedHashMap<String, String>()
		val db = readableDatabase
		var afterRowkey = ""
		do {
			val page = mutableListOf<Triple<String, Int, String>>()
			db.rawQuery(
				"""SELECT rowkey, length(payload), substr(payload, 1, ?)
				FROM mirror
				WHERE entity = ? AND rowkey > ?
				ORDER BY rowkey
				LIMIT $CACHE_READ_PAGE_SIZE""",
				arrayOf(CACHE_INLINE_PAYLOAD_CHARS.toString(), entity, afterRowkey),
			).use { cursor ->
				while (cursor.moveToNext()) page += Triple(cursor.getString(0), cursor.getInt(1), cursor.getString(2))
			}
			for ((rowkey, length, firstChunk) in page) {
				val stored = if (length <= firstChunk.length) firstChunk else readTextInChunks(
					db,
					"mirror",
					"payload",
					"entity = ? AND rowkey = ?",
					arrayOf(entity, rowkey),
				) ?: continue
				out[rowkey] = decodeMirrorPayload(entity, rowkey, stored)
			}
			afterRowkey = page.lastOrNull()?.first ?: break
		} while (page.size == CACHE_READ_PAGE_SIZE)
		return out
	}

	/** Only the cached canonical rows for one conversation, ordered as Core assigned them. */
	fun messageRows(sessionId: String): Map<String, String> {
		val out = LinkedHashMap<String, String>()
		val db = readableDatabase
		val sessionHash = sessionId.sha256()
		var afterMessageId = Long.MIN_VALUE
		var afterRowkey = ""
		do {
			val page = mutableListOf<MessagePayloadChunk>()
			db.rawQuery(
				"""SELECT m.rowkey, i.message_id, length(m.payload), substr(m.payload, 1, ?)
				FROM message_index i
				JOIN mirror m ON m.entity = 'messages' AND m.rowkey = i.rowkey
				WHERE i.session_hash = ?
				AND (i.message_id > ? OR (i.message_id = ? AND m.rowkey > ?))
				ORDER BY i.message_id, m.rowkey
				LIMIT $CACHE_READ_PAGE_SIZE""",
				arrayOf(
					CACHE_INLINE_PAYLOAD_CHARS.toString(),
					sessionHash,
					afterMessageId.toString(),
					afterMessageId.toString(),
					afterRowkey,
				),
			).use { cursor ->
				while (cursor.moveToNext()) {
					page += MessagePayloadChunk(cursor.getString(0), cursor.getLong(1), cursor.getInt(2), cursor.getString(3))
				}
			}
			for (chunk in page) {
				val stored = if (chunk.length <= chunk.firstChunk.length) chunk.firstChunk else readTextInChunks(
					db,
					"mirror",
					"payload",
					"entity = ? AND rowkey = ?",
					arrayOf("messages", chunk.rowkey),
				) ?: continue
				out[chunk.rowkey] = decodeMirrorPayload("messages", chunk.rowkey, stored)
			}
			val last = page.lastOrNull() ?: break
			afterMessageId = last.messageId
			afterRowkey = last.rowkey
		} while (page.size == CACHE_READ_PAGE_SIZE)
		return out
	}

	fun latestMessageId(sessionId: String): Long? =
		readableDatabase.rawQuery(
			"SELECT MAX(message_id) FROM message_index WHERE session_hash = ?",
			arrayOf(sessionId.sha256()),
		).use { cursor ->
			cursor.moveToFirst()
			if (cursor.isNull(0)) null else cursor.getLong(0)
		}

	fun chatHistoryCacheState(sessionId: String): ChatHistoryCacheState {
		readableDatabase.query(
			"chat_history_cache",
			arrayOf("complete", "next_before_id"),
			"session_hash = ?",
			arrayOf(sessionId.sha256()),
			null,
			null,
			null,
		).use { cursor ->
			if (!cursor.moveToFirst()) return ChatHistoryCacheState(started = false, complete = false, nextBeforeId = null)
			return ChatHistoryCacheState(
				started = true,
				complete = cursor.getInt(0) != 0,
				nextBeforeId = if (cursor.isNull(1)) null else cursor.getLong(1),
			)
		}
	}

	/** Atomically publish one canonical transcript page and its crash-resume checkpoint. */
	fun applyChatHistoryPage(
		sessionId: String,
		rows: Map<String, String>,
		nextBeforeId: Long?,
	) {
		require(sessionId.isNotBlank())
		require(nextBeforeId == null || nextBeforeId > 0)
		for ((rowkey, payload) in rows) {
			val row = Json.parseToJsonElement(payload).jsonObject
			val messageId = requireNotNull(row["id"]?.jsonPrimitive?.longOrNull)
			require(row["session_id"]?.jsonPrimitive?.content == sessionId)
			require(rowkey == "messages:$messageId")
		}
		val now = System.currentTimeMillis()
		val prepared = rows.map { (rowkey, payload) -> Triple(rowkey, payload, encodeMirrorPayload("messages", rowkey, payload)) }
		val db = writableDatabase
		db.beginTransaction()
		try {
			for ((rowkey, payload, encodedPayload) in prepared) {
				val values =
					ContentValues().apply {
						put("entity", "messages")
						put("rowkey", rowkey)
						put("payload", encodedPayload)
						put("updated_at", now)
					}
				db.insertWithOnConflict("mirror", null, values, SQLiteDatabase.CONFLICT_REPLACE)
				indexMessageRow(db, rowkey, payload)
			}
			val cache =
				ContentValues().apply {
					put("session_hash", sessionId.sha256())
					put("complete", if (nextBeforeId == null) 1 else 0)
					if (nextBeforeId == null) putNull("next_before_id") else put("next_before_id", nextBeforeId)
					put("updated_at", now)
				}
			db.insertWithOnConflict("chat_history_cache", null, cache, SQLiteDatabase.CONFLICT_REPLACE)
			db.setTransactionSuccessful()
		} finally {
			db.endTransaction()
		}
	}

	private fun indexMessageRow(
		db: SQLiteDatabase,
		rowkey: String,
		payload: String,
	) {
		db.delete("message_index", "rowkey = ?", arrayOf(rowkey))
		val row = runCatching { Json.parseToJsonElement(payload).jsonObject }.getOrNull() ?: return
		val sessionId = row["session_id"]?.jsonPrimitive?.content ?: return
		val messageId = row["id"]?.jsonPrimitive?.longOrNull ?: return
		val createdAt = row["created_at"]?.jsonPrimitive?.longOrNull ?: 0L
		val values =
			ContentValues().apply {
				put("rowkey", rowkey)
				put("session_hash", sessionId.sha256())
				put("message_id", messageId)
				put("created_at", createdAt)
			}
		db.insertWithOnConflict("message_index", null, values, SQLiteDatabase.CONFLICT_REPLACE)
	}

	/** Canonical mirror rows with every unresolved app mutation replayed in durable outbox order. */
	fun projectedRows(entity: String): List<JsonObject> {
		val canonical = rows(entity).values.mapNotNull { payload -> runCatching { Json.parseToJsonElement(payload).jsonObject }.getOrNull() }
		val operations = operationsProjecting(entity)
		if (operations.isEmpty()) return canonical
		val queued =
			outboxForOperations(operations).mapNotNull { item ->
				val rawPayload = runCatching(item::payloadObject).getOrNull() ?: return@mapNotNull null
				val payload = resolveRpcProjectionPayload(item.op, rawPayload, ::remoteRpcIdForLocal)
				OfflineQueuedMutation(item.op, payload, item.status == "failed")
			}
		return projectOfflineRows(entity, canonical, queued, localEntityReferences(entity))
	}

	private fun encodeMirrorPayload(
		entity: String,
		rowkey: String,
		payload: String,
	): String = sensitivePayloads.encode(mirrorPayloadScope(entity, rowkey), payload)

	private fun decodeMirrorPayload(
		entity: String,
		rowkey: String,
		payload: String,
	): String = sensitivePayloads.decode(mirrorPayloadScope(entity, rowkey), payload)

	fun wasNotificationPosted(id: Long): Boolean =
		readableDatabase
			.query(
				"notification_delivery",
				arrayOf("notification_id"),
				"notification_id = ?",
				arrayOf(id.toString()),
				null,
				null,
				null,
			)
			.use { it.moveToFirst() }

	fun markNotificationPosted(id: Long, postedAt: Long = System.currentTimeMillis()) {
		val values =
			ContentValues().apply {
				put("notification_id", id)
				put("posted_at", postedAt)
			}
		writableDatabase.insertWithOnConflict("notification_delivery", null, values, SQLiteDatabase.CONFLICT_IGNORE)
	}

	fun markNotificationAckQueued(id: Long) {
		val values = ContentValues().apply { put("ack_queued", 1) }
		writableDatabase.update("notification_delivery", values, "notification_id = ?", arrayOf(id.toString()))
	}

	fun scheduledReminders(): Map<String, Long> {
		val result = LinkedHashMap<String, Long>()
		readableDatabase.query("scheduled_reminders", null, null, null, null, null, "reminder_key").use { cursor ->
			val keyColumn = cursor.getColumnIndexOrThrow("reminder_key")
			val triggerColumn = cursor.getColumnIndexOrThrow("trigger_at")
			while (cursor.moveToNext()) result[cursor.getString(keyColumn)] = cursor.getLong(triggerColumn)
		}
		return result
	}

	fun setScheduledReminder(key: String, triggerAt: Long) {
		val values =
			ContentValues().apply {
				put("reminder_key", key)
				put("trigger_at", triggerAt)
			}
		writableDatabase.insertWithOnConflict("scheduled_reminders", null, values, SQLiteDatabase.CONFLICT_REPLACE)
	}

	fun removeScheduledReminder(key: String) {
		writableDatabase.delete("scheduled_reminders", "reminder_key = ?", arrayOf(key))
	}

	fun snoozedReminders(): Map<String, Pair<Long, String>> {
		val result = LinkedHashMap<String, Pair<Long, String>>()
		readableDatabase.query("snoozed_reminders", null, null, null, null, null, "reminder_key").use { cursor ->
			val keyColumn = cursor.getColumnIndexOrThrow("reminder_key")
			val triggerColumn = cursor.getColumnIndexOrThrow("trigger_at")
			val payloadColumn = cursor.getColumnIndexOrThrow("payload")
			while (cursor.moveToNext()) result[cursor.getString(keyColumn)] = cursor.getLong(triggerColumn) to cursor.getString(payloadColumn)
		}
		return result
	}

	fun setSnoozedReminder(
		key: String,
		triggerAt: Long,
		payload: String,
	): Boolean {
		val values =
			ContentValues().apply {
				put("reminder_key", key)
				put("trigger_at", triggerAt)
				put("payload", payload)
			}
		return writableDatabase.insertWithOnConflict(
			"snoozed_reminders",
			null,
			values,
			SQLiteDatabase.CONFLICT_REPLACE,
		) != -1L
	}

	fun removeSnoozedReminder(key: String) {
		writableDatabase.delete("snoozed_reminders", "reminder_key = ?", arrayOf(key))
	}

	private fun decodeRecordPayload(
		recordId: String,
		payload: String,
	): String = sensitivePayloads.decode(recordPayloadScope(recordId), payload)

	private fun encodeOutboxPayload(
		@Suppress("UNUSED_PARAMETER") op: String,
		idemKey: String,
		payload: String,
	): String = sensitivePayloads.encode(outboxPayloadScope(idemKey), payload)

	private fun decodeOutboxPayload(
		@Suppress("UNUSED_PARAMETER") op: String,
		idemKey: String,
		payload: String,
	): String = sensitivePayloads.decode(outboxPayloadScope(idemKey), payload)

	/** Resolve Android's long-lived lookup URI to an opaque Clara identifier. */
	fun phoneContactId(
		providerReference: String,
		providerIdentity: String = providerReference,
		now: Long = System.currentTimeMillis(),
	): String {
		require(providerReference.isNotBlank() && providerIdentity.isNotBlank() && now > 0)
		val digest = providerIdentity.sha256()
		val database = writableDatabase
		database.beginTransaction()
		try {
			val existingByIdentity =
				database.query(
					"phone_contact_provider_map",
					arrayOf("contact_id"),
					"provider_key_hash = ?",
					arrayOf(digest),
					null,
					null,
					null,
				).use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null }
			val existing = existingByIdentity
			if (existing != null) {
				val values =
					ContentValues().apply {
						put("provider_key_hash", digest)
						put("provider_reference", providerReference)
						put("updated_at", now)
					}
				database.update("phone_contact_provider_map", values, "contact_id = ?", arrayOf(existing))
				database.setTransactionSuccessful()
				return existing
			}
			val contactId = UUID.randomUUID().toString()
			val values =
				ContentValues().apply {
					put("contact_id", contactId)
					put("provider_key_hash", digest)
					// This is only an opaque Android lookup URI in the app-private DB.
					// Avoid one hardware-Keystore operation for every provider row.
					put("provider_reference", providerReference)
					put("updated_at", now)
				}
			database.insertOrThrow("phone_contact_provider_map", null, values)
			database.setTransactionSuccessful()
			return contactId
		} finally {
			database.endTransaction()
		}
	}

	fun rebindPhoneContactProvider(contactId: String, providerReference: String, providerIdentity: String, now: Long = System.currentTimeMillis()): Boolean =
		runCatching {
			writableDatabase.update(
				"phone_contact_provider_map",
				ContentValues().apply {
					put("provider_key_hash", providerIdentity.sha256())
					put("provider_reference", providerReference)
					put("updated_at", now)
				},
				"contact_id = ?",
				arrayOf(contactId),
			) == 1
		}.getOrDefault(false)

	fun phoneContactMutationTarget(contactId: String): PhoneContactMutationTarget? =
		readableDatabase
			.query(
				"phone_contact_provider_map",
				arrayOf("provider_reference", "included", "selected", "provider_fingerprint"),
				"contact_id = ?",
				arrayOf(contactId),
				null,
				null,
				null,
			)
			.use { cursor ->
				if (!cursor.moveToFirst()) return@use null
				PhoneContactMutationTarget(
					decodePhoneContactProviderReference(contactId, cursor.getString(0)),
					cursor.getInt(1) == 1,
					cursor.getInt(2) == 1,
					if (cursor.isNull(3)) null else cursor.getString(3),
				)
			}

	fun phoneContactProviderReference(contactId: String): String? = phoneContactMutationTarget(contactId)?.providerReference

	fun phoneContactProviderStates(): List<PhoneContactProviderState> {
		val result = mutableListOf<PhoneContactProviderState>()
		readableDatabase.query(
			"phone_contact_provider_map",
			arrayOf("contact_id", "provider_key_hash", "provider_reference", "source_updated_at", "display_name", "included", "selected", "provider_fingerprint"),
			null,
			null,
			null,
			null,
			"contact_id",
		).use { cursor ->
			while (cursor.moveToNext()) {
				result += PhoneContactProviderState(
					contactId = cursor.getString(0),
					providerKeyHash = cursor.getString(1),
					providerReference = decodePhoneContactProviderReference(cursor.getString(0), cursor.getString(2)),
					sourceUpdatedAt = cursor.getLong(3),
					displayName = cursor.getString(4),
					included = cursor.getInt(5) == 1,
					selected = cursor.getInt(6) == 1,
					providerFingerprint = if (cursor.isNull(7)) null else cursor.getString(7),
				)
			}
		}
		return result
	}

	fun phoneContactSelectedReferences(): List<PhoneContactSelectedReference> {
		val result = mutableListOf<PhoneContactSelectedReference>()
		readableDatabase.query(
			"phone_contact_provider_map",
			arrayOf("contact_id", "provider_reference", "display_name"),
			"selected = 1",
			null,
			null,
			null,
			"display_name COLLATE NOCASE, contact_id",
		).use { cursor ->
			while (cursor.moveToNext()) {
				val contactId = cursor.getString(0)
				result += PhoneContactSelectedReference(
					contactId = contactId,
					providerReference = decodePhoneContactProviderReference(contactId, cursor.getString(1)),
					displayName = cursor.getString(2),
				)
			}
		}
		return result
	}

	fun phoneContactSelectedSummaries(): List<PhoneContactSummaryState> {
		val result = mutableListOf<PhoneContactSummaryState>()
		readableDatabase.query(
			"phone_contact_provider_map",
			arrayOf("contact_id", "display_name"),
			"selected = 1",
			null,
			null,
			null,
			"display_name COLLATE NOCASE, contact_id",
		).use { cursor ->
			while (cursor.moveToNext()) result += PhoneContactSummaryState(cursor.getString(0), cursor.getString(1))
		}
		return result
	}

	fun setPhoneContactSelected(
		contactId: String,
		selected: Boolean,
		now: Long = System.currentTimeMillis(),
	): Boolean =
		writableDatabase.update(
			"phone_contact_provider_map",
			ContentValues().apply {
				put("selected", if (selected) 1 else 0)
				put("updated_at", now)
			},
			"contact_id = ?",
			arrayOf(contactId),
		) == 1

	fun removePhoneContactSelection(
		contactId: String,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		val database = writableDatabase
		database.beginTransaction()
		return try {
			val fingerprint =
				database.query(
					"phone_contact_provider_map",
					arrayOf("provider_fingerprint"),
					"contact_id = ? AND selected = 1",
					arrayOf(contactId),
					null,
					null,
					null,
				).use { cursor -> if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getString(0) else null }
					?: return false
			val changed =
				database.update(
					"phone_contact_provider_map",
					ContentValues().apply {
						put("selected", 0)
						put("included", 0)
						put("updated_at", now)
					},
					"contact_id = ? AND selected = 1",
					arrayOf(contactId),
				) == 1
			if (!changed) return false
			insertOutboxOrThrow(
				database,
				"phone.contact.changes",
				buildJsonObject {
					put("upserts", JsonArray(emptyList()))
					put(
						"removals",
						JsonArray(
							listOf(
								buildJsonObject {
									put("id", contactId)
									put("expectedProviderFingerprint", fingerprint)
								},
							),
						),
					)
				},
				"phone-contact-changes-${UUID.randomUUID()}",
				now,
			)
			database.setTransactionSuccessful()
			true
		} finally {
			database.endTransaction()
		}
	}

	/**
	 * Publish one authoritative contact snapshot. Only lightweight provider state
	 * remains after the encrypted, crash-safe outbox sequence is acknowledged.
	 */
	fun replacePhoneContactSnapshot(
		mode: String,
		fields: Set<String>,
		records: Iterable<PhoneContactSnapshotRecord>,
		scanId: String = UUID.randomUUID().toString(),
		now: Long = System.currentTimeMillis(),
	): Boolean {
		require(mode == "all" || mode == "selected")
		require(fields.all { it in PHONE_CONTACT_FIELDS } && now > 0)
		val database = writableDatabase
		database.beginTransaction()
		return try {
			database.delete("outbox", "op LIKE 'phone.contact.%'", null)
			database.update("phone_contact_provider_map", ContentValues().apply { put("included", 0) }, null, null)
			insertOutboxOrThrow(
				database,
				"phone.contact.configure",
				buildJsonObject {
					put("enabled", true)
					put("mode", mode)
					put("fields", JsonArray(fields.sorted().map(::JsonPrimitive)))
				},
				"phone-contact-configure-${UUID.randomUUID()}",
				now,
			)
			insertOutboxOrThrow(
				database,
				"phone.contact.scan.begin",
				buildJsonObject { put("scanId", scanId) },
				"phone-contact-begin-$scanId",
				now,
			)
			val contactIds = mutableSetOf<String>()
			val batch = ArrayList<JsonObject>(PHONE_CONTACT_BATCH_SIZE)
			var batchIndex = 0
			var batchBytes = 0
			var contactCount = 0
			fun flushBatch() {
				if (batch.isEmpty()) return
				insertOutboxOrThrow(
					database,
					"phone.contact.batch",
					buildJsonObject {
						put("scanId", scanId)
						put("batchIndex", batchIndex)
						put("contacts", JsonArray(batch))
					},
					"phone-contact-batch-$scanId-$batchIndex",
					now,
				)
				batch.clear()
				batchBytes = 0
				batchIndex += 1
			}
			for (record in records) {
				require(record.contactId.isNotBlank() && record.sourceUpdatedAt >= 0 && record.observedAt > 0)
				require(contactIds.add(record.contactId))
				val payload = Json.parseToJsonElement(record.payload).jsonObject
				require(payload["id"]?.jsonPrimitive?.content == record.contactId)
				updatePhoneContactProviderState(database, record, included = true, now)
				val payloadBytes = payload.encodedSize()
				require(payloadBytes <= PHONE_CONTACT_BATCH_CONTENT_BYTES)
				if (
					batch.isNotEmpty() &&
					(batch.size == PHONE_CONTACT_BATCH_SIZE || batchBytes + payloadBytes + 1 > PHONE_CONTACT_BATCH_CONTENT_BYTES)
				) flushBatch()
				batch += payload
				batchBytes += payloadBytes + if (batch.size == 1) 0 else 1
				contactCount += 1
			}
			flushBatch()
			insertOutboxOrThrow(
				database,
				"phone.contact.scan.finish",
				buildJsonObject {
					put("scanId", scanId)
					put("batchCount", batchIndex)
					put("contactCount", contactCount)
				},
				"phone-contact-finish-$scanId",
				now,
			)
			database.setTransactionSuccessful()
			true
		} finally {
			database.endTransaction()
		}
	}

	/** Queue a bounded incremental delta and advance provider cursors atomically. */
	fun enqueuePhoneContactChanges(
		upserts: Iterable<PhoneContactSnapshotRecord>,
		removals: List<PhoneContactRemoval>,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		require(now > 0)
		require(removals.map { it.contactId }.distinct().size == removals.size)
		val removalIds = removals.mapTo(mutableSetOf(), PhoneContactRemoval::contactId)
		val database = writableDatabase
		database.beginTransaction()
		return try {
			val contactIds = mutableSetOf<String>()
			val upsertBatch = ArrayList<JsonObject>(PHONE_CONTACT_BATCH_SIZE)
			var upsertBatchBytes = 0
			var changed = false
			fun queue(upsertsForWrite: List<JsonObject>, removalsForWrite: List<JsonObject>) {
				val idemKey = "phone-contact-changes-${UUID.randomUUID()}"
				insertOutboxOrThrow(
					database,
					"phone.contact.changes",
					buildJsonObject {
						put("upserts", JsonArray(upsertsForWrite))
						put("removals", JsonArray(removalsForWrite))
					},
					idemKey,
					now,
				)
			}
			fun flushUpserts() {
				if (upsertBatch.isEmpty()) return
				queue(upsertBatch, emptyList())
				upsertBatch.clear()
				upsertBatchBytes = 0
			}
			for (record in upserts) {
				require(record.contactId.isNotBlank() && record.sourceUpdatedAt >= 0 && record.observedAt > 0)
				require(contactIds.add(record.contactId) && record.contactId !in removalIds)
				val contact = Json.parseToJsonElement(record.payload).jsonObject
				require(contact["id"]?.jsonPrimitive?.content == record.contactId)
				val change = buildJsonObject {
					put("contact", contact)
					record.expectedProviderFingerprint?.let { put("expectedProviderFingerprint", it) }
						?: put("expectedProviderFingerprint", JsonNull)
				}
				val changeBytes = change.encodedSize()
				require(changeBytes <= PHONE_CONTACT_BATCH_CONTENT_BYTES)
				if (
					upsertBatch.isNotEmpty() &&
					(upsertBatch.size == PHONE_CONTACT_BATCH_SIZE || upsertBatchBytes + changeBytes + 1 > PHONE_CONTACT_BATCH_CONTENT_BYTES)
				) flushUpserts()
				upsertBatch += change
				upsertBatchBytes += changeBytes + if (upsertBatch.size == 1) 0 else 1
				updatePhoneContactProviderState(database, record, included = true, now)
				changed = true
			}
			flushUpserts()
			val removalChanges =
				removals.map { removal ->
					buildJsonObject {
						put("id", removal.contactId)
						put("expectedProviderFingerprint", removal.expectedProviderFingerprint)
					}
				}
			for (batch in phoneContactBatches(removalChanges)) queue(emptyList(), batch)
			for ((contactId) in removals) {
				database.update(
					"phone_contact_provider_map",
					ContentValues().apply { put("included", 0) },
					"contact_id = ?",
					arrayOf(contactId),
				)
				changed = true
			}
			if (!changed) return false
			database.setTransactionSuccessful()
			true
		} finally {
			database.endTransaction()
		}
	}

	private fun phoneContactBatches(values: List<JsonObject>): List<List<JsonObject>> {
		if (values.isEmpty()) return emptyList()
		val result = mutableListOf<List<JsonObject>>()
		var batch = ArrayList<JsonObject>(PHONE_CONTACT_BATCH_SIZE)
		var batchBytes = 0
		for (value in values) {
			val valueBytes = value.encodedSize()
			require(valueBytes <= PHONE_CONTACT_BATCH_CONTENT_BYTES)
			if (
				batch.isNotEmpty() &&
				(batch.size == PHONE_CONTACT_BATCH_SIZE || batchBytes + valueBytes + 1 > PHONE_CONTACT_BATCH_CONTENT_BYTES)
			) {
				result += batch
				batch = ArrayList(PHONE_CONTACT_BATCH_SIZE)
				batchBytes = 0
			}
			batch += value
			batchBytes += valueBytes + if (batch.size == 1) 0 else 1
		}
		if (batch.isNotEmpty()) result += batch
		return result
	}

	private fun updatePhoneContactProviderState(
		database: SQLiteDatabase,
		record: PhoneContactSnapshotRecord,
		included: Boolean,
		now: Long,
	) {
		val payload = Json.parseToJsonElement(record.payload).jsonObject
		val values =
			ContentValues().apply {
				put("source_updated_at", record.sourceUpdatedAt)
				put("provider_fingerprint", payload["providerFingerprint"]?.jsonPrimitive?.content)
				put("display_name", payload["displayName"]?.jsonPrimitive?.content.orEmpty())
				put("included", if (included) 1 else 0)
				put("updated_at", now)
			}
		check(database.update("phone_contact_provider_map", values, "contact_id = ?", arrayOf(record.contactId)) == 1) {
			"Contact provider mapping is missing"
		}
	}

	fun configurePhoneContacts(
		mode: String,
		fields: Set<String>,
		now: Long = System.currentTimeMillis(),
	): Boolean = replacePhoneContactControlOperation(
		"phone.contact.configure",
		buildJsonObject {
			put("enabled", true)
			put("mode", mode)
			put("fields", JsonArray(fields.sorted().map(::JsonPrimitive)))
		},
		"phone-contact-configure-${UUID.randomUUID()}",
		now,
		forgetLocalData = false,
	)

	fun disablePhoneContacts(
		mode: String,
		fields: Set<String>,
		now: Long = System.currentTimeMillis(),
	): Boolean = replacePhoneContactControlOperation(
		"phone.contact.configure",
		buildJsonObject {
			put("enabled", false)
			put("mode", mode)
			put("fields", JsonArray(fields.sorted().map(::JsonPrimitive)))
		},
		"phone-contact-disable-${UUID.randomUUID()}",
		now,
		forgetLocalData = false,
	)

	fun purgePhoneContacts(now: Long = System.currentTimeMillis()): Boolean =
		replacePhoneContactControlOperation(
			"phone.contact.purge",
			buildJsonObject { put("scope", "all") },
			"phone-contact-purge-${UUID.randomUUID()}",
			now,
			forgetLocalData = true,
		)

	fun retryFailedPhoneContactOutbox(): Int {
		val database = writableDatabase
		database.beginTransaction()
		return try {
			val failed = database.delete("outbox", "status = 'failed' AND op LIKE 'phone.contact.%'", null)
			if (failed == 0) return 0
			if (
				!appContext.getSharedPreferences(PHONE_CONTACT_PREFERENCES, Context.MODE_PRIVATE)
					.edit().putBoolean(PHONE_CONTACT_FORCE_FULL, true).commit()
			) return 0
			database.setTransactionSuccessful()
			failed
		} finally {
			database.endTransaction()
		}
	}

	fun phoneContactDataSummary(): PhoneContactDataSummary {
		val retained = readableDatabase.rawQuery("SELECT COUNT(*) FROM phone_contact_provider_map WHERE included = 1", null).use {
			it.moveToFirst()
			it.getInt(0)
		}
		val queue =
			readableDatabase.rawQuery(
				"SELECT COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0), " +
					"COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) " +
					"FROM outbox WHERE op LIKE 'phone.contact.%'",
				null,
			).use { cursor -> cursor.moveToFirst(); cursor.getInt(0) to cursor.getInt(1) }
		return PhoneContactDataSummary(retained, queue.first, queue.second)
	}

	private fun replacePhoneContactControlOperation(
		op: String,
		payload: JsonObject,
		idemKey: String,
		now: Long,
		forgetLocalData: Boolean,
	): Boolean {
		require(now > 0)
		val database = writableDatabase
		database.beginTransaction()
		return try {
			database.delete("outbox", "op LIKE 'phone.contact.%'", null)
			if (forgetLocalData) {
				database.delete("phone_contact_provider_map", null, null)
			}
			insertOutboxOrThrow(database, op, payload, idemKey, now)
			database.setTransactionSuccessful()
			true
		} finally {
			database.endTransaction()
		}
	}

	private fun insertOutboxOrThrow(
		database: SQLiteDatabase,
		op: String,
		payload: JsonObject,
		idemKey: String,
		createdAt: Long,
	) {
		val values =
			ContentValues().apply {
				put("op", op)
				put("payload", encodeOutboxPayload(op, idemKey, payload.toString()))
				put("idem_key", idemKey)
				put("created_at", createdAt)
			}
		database.insertOrThrow("outbox", null, values)
	}

	private fun decodePhoneContactProviderReference(
		contactId: String,
		providerReference: String,
	): String = sensitivePayloads.decode(phoneContactProviderScope(contactId), providerReference)

	fun phoneCalendarEventEtags(providerCalendarId: String): Map<String, String> {
		val result = LinkedHashMap<String, String>()
		readableDatabase.query(
			"phone_calendar_event_cache",
			arrayOf("provider_event_id", "etag"),
			"provider_calendar_id = ?",
			arrayOf(providerCalendarId),
			null,
			null,
			"provider_event_id",
		).use { cursor -> while (cursor.moveToNext()) result[cursor.getString(0)] = cursor.getString(1) }
		return result
	}

	fun phoneCalendarDataSummary(): PhoneCalendarDataSummary {
		val links =
			rows("calendarLinks").values.mapNotNull { payload ->
				runCatching { Json.parseToJsonElement(payload).jsonObject }.getOrNull()
			}
		val calendars = rows("deviceCalendars").size
		val imported = links.count { it["entity_type"]?.jsonPrimitive?.content == "event" && it["ownership"]?.jsonPrimitive?.content == "device_only" }
		val preserved = links.count { it["entity_type"]?.jsonPrimitive?.content == "event" && it["ownership"]?.jsonPrimitive?.content == "linked" }
		val queue =
			readableDatabase.rawQuery(
				"SELECT COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0), " +
					"COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) " +
					"FROM outbox WHERE op LIKE 'phone.calendar.%'",
				null,
			).use { cursor -> cursor.moveToFirst(); cursor.getInt(0) to cursor.getInt(1) }
		return PhoneCalendarDataSummary(calendars, links.size, imported, preserved, queue.first, queue.second)
	}

	fun retryFailedPhoneCalendarOutbox(): Int {
		val values =
			ContentValues().apply {
				put("status", "pending")
				put("retryable", 1)
				put("attempts", 0)
				putNull("last_error")
				put("next_attempt_at", 0)
			}
		return writableDatabase.update(
			"outbox",
			values,
			"status = 'failed' AND op LIKE 'phone.calendar.%'",
			null,
		)
	}

	/** Stop all calendar work while optionally retaining one exact disable configuration. */
	fun clearPhoneCalendarOperationalState(retainedConfigurationIdemKey: String? = null) {
		val database = writableDatabase
		database.beginTransaction()
		try {
			clearPhoneCalendarOperationalState(database, retainedConfigurationIdemKey)
			database.setTransactionSuccessful()
		} finally {
			database.endTransaction()
		}
	}

	/** Atomically cancel prior calendar work and replace it with one authoritative operation. */
	fun replacePhoneCalendarOperations(
		op: String,
		payload: JsonObject,
		idemKey: String,
		forgetMirror: Boolean = false,
	): Boolean {
		require(op == "phone.calendar.configure" || op == "phone.calendar.purge")
		val database = writableDatabase
		database.beginTransaction()
		return try {
			clearPhoneCalendarOperationalState(database, retainedConfigurationIdemKey = null)
			if (forgetMirror) {
				database.delete("mirror", "entity IN ('deviceCalendars', 'calendarLinks')", null)
			}
			val queued = enqueueOutbox(op, payload, idemKey)
			if (queued) database.setTransactionSuccessful()
			queued
		} finally {
			database.endTransaction()
		}
	}

	private fun clearPhoneCalendarOperationalState(
		database: SQLiteDatabase,
		retainedConfigurationIdemKey: String?,
	) {
		if (retainedConfigurationIdemKey == null) {
			database.delete("outbox", "op LIKE 'phone.calendar.%'", null)
		} else {
			database.delete(
				"outbox",
				"op LIKE 'phone.calendar.%' AND idem_key <> ?",
				arrayOf(retainedConfigurationIdemKey),
			)
		}
		database.delete("phone_calendar_event_cache", null, null)
		database.delete("phone_calendar_link_delivery", null, null)
	}

	fun markPhoneCalendarEventSeen(
		providerCalendarId: String,
		providerEventId: String,
		etag: String,
		generation: Long,
		now: Long = System.currentTimeMillis(),
	) {
		require(providerCalendarId.isNotBlank() && providerEventId.isNotBlank() && etag.isNotBlank() && generation > 0)
		writableDatabase.execSQL(
			"""INSERT INTO phone_calendar_event_cache
			   (provider_calendar_id, provider_event_id, etag, seen_generation, updated_at)
			   VALUES (?, ?, ?, ?, ?)
			   ON CONFLICT(provider_calendar_id, provider_event_id) DO UPDATE SET
			     etag = excluded.etag,
			     seen_generation = excluded.seen_generation,
			     updated_at = excluded.updated_at""",
			arrayOf<Any>(providerCalendarId, providerEventId, etag, generation, now),
		)
	}

	fun stalePhoneCalendarEvents(
		providerCalendarId: String,
		generation: Long,
	): List<String> {
		val result = mutableListOf<String>()
		readableDatabase.query(
			"phone_calendar_event_cache",
			arrayOf("provider_event_id"),
			"provider_calendar_id = ? AND seen_generation <> ?",
			arrayOf(providerCalendarId, generation.toString()),
			null,
			null,
			"provider_event_id",
		).use { cursor -> while (cursor.moveToNext()) result += cursor.getString(0) }
		return result
	}

	fun removePhoneCalendarEventCache(
		providerCalendarId: String,
		providerEventId: String,
	): Boolean =
		writableDatabase.delete(
			"phone_calendar_event_cache",
			"provider_calendar_id = ? AND provider_event_id = ?",
			arrayOf(providerCalendarId, providerEventId),
		) == 1

	fun claimPhoneCalendarLinkWrite(
		linkId: String,
		action: String,
		desiredEtag: String,
		now: Long = System.currentTimeMillis(),
		leaseMs: Long = 5 * 60 * 1_000L,
	): Boolean {
		require(linkId.isNotBlank() && action in setOf("create", "update", "delete") && desiredEtag.isNotBlank())
		val database = writableDatabase
		database.beginTransaction()
		try {
			val current =
				database.query(
					"phone_calendar_link_delivery",
					null,
					"link_id = ?",
					arrayOf(linkId),
					null,
					null,
					null,
				).use { cursor ->
					if (!cursor.moveToFirst()) {
						null
					} else {
						PhoneCalendarWriteClaim(
							action = cursor.getString(cursor.getColumnIndexOrThrow("action")),
							desiredEtag = cursor.getString(cursor.getColumnIndexOrThrow("desired_etag")),
							status = cursor.getString(cursor.getColumnIndexOrThrow("status")),
							updatedAt = cursor.getLong(cursor.getColumnIndexOrThrow("updated_at")),
						)
					}
				}
			if (
				current?.action == action &&
				current.desiredEtag == desiredEtag &&
				(current.status == "reported" || current.updatedAt > now - leaseMs)
			) {
				database.setTransactionSuccessful()
				return false
			}
			val values =
				ContentValues().apply {
					put("link_id", linkId)
					put("action", action)
					put("desired_etag", desiredEtag)
					put("status", "processing")
					put("updated_at", now)
				}
			database.insertWithOnConflict("phone_calendar_link_delivery", null, values, SQLiteDatabase.CONFLICT_REPLACE)
			database.setTransactionSuccessful()
			return true
		} finally {
			database.endTransaction()
		}
	}

	fun markPhoneCalendarLinkWriteReported(
		linkId: String,
		action: String,
		desiredEtag: String,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		val values = ContentValues().apply { put("status", "reported"); put("updated_at", now) }
		return writableDatabase.update(
			"phone_calendar_link_delivery",
			values,
			"link_id = ? AND action = ? AND desired_etag = ? AND status = 'processing'",
			arrayOf(linkId, action, desiredEtag),
		) == 1
	}

	fun prunePhoneCalendarLinkWrites(retainedLinkIds: Set<String>) {
		val existing = mutableListOf<String>()
		readableDatabase.query("phone_calendar_link_delivery", arrayOf("link_id"), null, null, null, null, null).use { cursor ->
			while (cursor.moveToNext()) existing += cursor.getString(0)
		}
		for (linkId in existing) if (linkId !in retainedLinkIds) writableDatabase.delete("phone_calendar_link_delivery", "link_id = ?", arrayOf(linkId))
	}

	fun observePhoneNotificationSource(
		packageName: String,
		channelId: String,
		appName: String,
		channelName: String?,
		category: String?,
		observedAt: Long,
	) {
		writableDatabase.execSQL(
			"""INSERT INTO phone_notification_sources
			   (package_name, channel_id, app_name, channel_name, category, last_seen_at, observed_count)
			   VALUES (?, ?, ?, ?, ?, ?, 1)
			   ON CONFLICT(package_name, channel_id) DO UPDATE SET
			     app_name = excluded.app_name,
			     channel_name = excluded.channel_name,
			     category = excluded.category,
			     last_seen_at = MAX(phone_notification_sources.last_seen_at, excluded.last_seen_at),
			     observed_count = phone_notification_sources.observed_count + 1""",
			arrayOf<Any?>(packageName, channelId, appName, channelName, category, observedAt),
		)
	}

	fun phoneNotificationSources(): List<PhoneNotificationSource> {
		val result = mutableListOf<PhoneNotificationSource>()
		readableDatabase.query(
			"phone_notification_sources",
			null,
			null,
			null,
			null,
			null,
			"app_name COLLATE NOCASE, channel_name COLLATE NOCASE, channel_id",
		).use { cursor ->
			while (cursor.moveToNext()) {
				result +=
					PhoneNotificationSource(
						packageName = cursor.getString(cursor.getColumnIndexOrThrow("package_name")),
						channelId = cursor.getString(cursor.getColumnIndexOrThrow("channel_id")),
						appName = cursor.getString(cursor.getColumnIndexOrThrow("app_name")),
						channelName = cursor.getString(cursor.getColumnIndexOrThrow("channel_name")),
						category = cursor.getString(cursor.getColumnIndexOrThrow("category")),
						lastSeenAt = cursor.getLong(cursor.getColumnIndexOrThrow("last_seen_at")),
						observedCount = cursor.getInt(cursor.getColumnIndexOrThrow("observed_count")),
					)
			}
		}
		return result
	}

	fun upsertPhoneNotificationRecord(
		recordId: String,
		notificationKey: String,
		packageName: String,
		postTime: Long,
		payload: String,
		updatedAt: Long,
	) {
		val values =
			ContentValues().apply {
				put("record_id", recordId)
				put("notification_key", notificationKey)
				put("package_name", packageName)
				put("post_time", postTime)
				put("active", 1)
				put("payload", sensitivePayloads.encode(recordPayloadScope(recordId), payload))
				put("updated_at", updatedAt)
			}
		writableDatabase.insertWithOnConflict(
			"phone_notification_records",
			null,
			values,
			SQLiteDatabase.CONFLICT_REPLACE,
		)
	}

	fun phoneNotificationRecord(
		notificationKey: String,
		postTime: Long,
	): PhoneNotificationRecord? =
		readableDatabase.query(
			"phone_notification_records",
			null,
			"notification_key = ? AND post_time = ?",
			arrayOf(notificationKey, postTime.toString()),
			null,
			null,
			null,
		).use { cursor ->
			if (!cursor.moveToFirst()) return@use null
			PhoneNotificationRecord(
				recordId = cursor.getString(cursor.getColumnIndexOrThrow("record_id")),
				notificationKey = cursor.getString(cursor.getColumnIndexOrThrow("notification_key")),
				packageName = cursor.getString(cursor.getColumnIndexOrThrow("package_name")),
				postTime = cursor.getLong(cursor.getColumnIndexOrThrow("post_time")),
				active = cursor.getInt(cursor.getColumnIndexOrThrow("active")) != 0,
				payload = decodeRecordPayload(
					cursor.getString(cursor.getColumnIndexOrThrow("record_id")),
					cursor.getString(cursor.getColumnIndexOrThrow("payload")),
				),
				updatedAt = cursor.getLong(cursor.getColumnIndexOrThrow("updated_at")),
			)
		}

	fun activePhoneNotificationRecord(notificationKey: String): PhoneNotificationRecord? =
		readableDatabase.query(
			"phone_notification_records",
			null,
			"notification_key = ? AND active = 1",
			arrayOf(notificationKey),
			null,
			null,
			"updated_at DESC",
			"1",
		).use { cursor ->
			if (!cursor.moveToFirst()) return@use null
			PhoneNotificationRecord(
				recordId = cursor.getString(cursor.getColumnIndexOrThrow("record_id")),
				notificationKey = cursor.getString(cursor.getColumnIndexOrThrow("notification_key")),
				packageName = cursor.getString(cursor.getColumnIndexOrThrow("package_name")),
				postTime = cursor.getLong(cursor.getColumnIndexOrThrow("post_time")),
				active = true,
				payload = decodeRecordPayload(
					cursor.getString(cursor.getColumnIndexOrThrow("record_id")),
					cursor.getString(cursor.getColumnIndexOrThrow("payload")),
				),
				updatedAt = cursor.getLong(cursor.getColumnIndexOrThrow("updated_at")),
			)
		}

	fun activePhoneNotificationRecordById(recordId: String): PhoneNotificationRecord? =
		readableDatabase.query(
			"phone_notification_records",
			null,
			"record_id = ? AND active = 1",
			arrayOf(recordId),
			null,
			null,
			null,
		).use { cursor ->
			if (!cursor.moveToFirst()) return@use null
			PhoneNotificationRecord(
				recordId = cursor.getString(cursor.getColumnIndexOrThrow("record_id")),
				notificationKey = cursor.getString(cursor.getColumnIndexOrThrow("notification_key")),
				packageName = cursor.getString(cursor.getColumnIndexOrThrow("package_name")),
				postTime = cursor.getLong(cursor.getColumnIndexOrThrow("post_time")),
				active = true,
				payload = decodeRecordPayload(
					cursor.getString(cursor.getColumnIndexOrThrow("record_id")),
					cursor.getString(cursor.getColumnIndexOrThrow("payload")),
				),
				updatedAt = cursor.getLong(cursor.getColumnIndexOrThrow("updated_at")),
			)
		}

	fun deactivatePhoneNotificationRecord(
		recordId: String,
		updatedAt: Long,
	): Boolean =
		writableDatabase.update(
			"phone_notification_records",
			ContentValues().apply {
				put("active", 0)
				put("updated_at", updatedAt)
			},
			"record_id = ? AND active = 1",
			arrayOf(recordId),
		) == 1

	fun prunePhoneNotificationRecords(
		now: Long = System.currentTimeMillis(),
		retentionMs: Long = PHONE_NOTIFICATION_RETENTION_MS,
	): Int {
		require(retentionMs > 0)
		return writableDatabase.delete(
			"phone_notification_records",
			"active = 0 AND updated_at < ?",
			arrayOf((now - retentionMs).toString()),
		)
	}

	fun phoneNotificationStats(): PhoneNotificationStats {
		val recordStats =
			readableDatabase.rawQuery(
				"SELECT COUNT(*), COALESCE(SUM(active), 0), MAX(updated_at) FROM phone_notification_records",
				null,
			).use { cursor ->
				cursor.moveToFirst()
				Triple(cursor.getInt(0), cursor.getInt(1), cursor.getLong(2).takeUnless { cursor.isNull(2) })
			}
		val queueStats =
			readableDatabase.rawQuery(
				"SELECT COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0), " +
					"COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) " +
					"FROM outbox WHERE op LIKE 'phone.notification.%'",
				null,
			).use { cursor -> cursor.moveToFirst(); cursor.getInt(0) to cursor.getInt(1) }
		return PhoneNotificationStats(recordStats.first, recordStats.second, queueStats.first, queueStats.second, recordStats.third)
	}

	fun retryFailedPhoneNotificationOutbox(): Int {
		val values =
			ContentValues().apply {
				put("status", "pending")
				put("retryable", 1)
				put("attempts", 0)
				putNull("last_error")
				put("next_attempt_at", 0)
			}
		return writableDatabase.update(
			"outbox",
			values,
			"status = 'failed' AND op LIKE 'phone.notification.%'",
			null,
		)
	}

	fun clearPhoneNotificationHistory() {
		val db = writableDatabase
		db.beginTransaction()
		try {
			clearPhoneNotificationHistory(db)
			db.setTransactionSuccessful()
		} finally {
			db.endTransaction()
		}
	}

	fun clearPhoneNotificationHistoryAndEnqueuePurge(idemKey: String): Boolean {
		val db = writableDatabase
		db.beginTransaction()
		return try {
			clearPhoneNotificationHistory(db)
			val queued = enqueueOutbox("phone.notification.purge", JsonObject(mapOf("scope" to JsonPrimitive("all"))), idemKey)
			if (queued) db.setTransactionSuccessful()
			queued
		} finally {
			db.endTransaction()
		}
	}

	private fun clearPhoneNotificationHistory(db: SQLiteDatabase) {
		purgeAutomationEvents(db, setOf(PhoneAutomationEventKind.NOTIFICATION))
		db.delete("phone_notification_records", null, null)
		db.delete("phone_notification_sources", null, null)
		db.delete("phone_notification_command_delivery", null, null)
		db.delete(
			"outbox",
			"op IN ('phone.notification.upsert', 'phone.notification.remove', 'phone.notification.command.result')",
			null,
		)
	}

	fun phoneNotificationCommandDeliveries(): Map<String, PhoneNotificationCommandDelivery> {
		val result = LinkedHashMap<String, PhoneNotificationCommandDelivery>()
		readableDatabase.query(
			"phone_notification_command_delivery",
			null,
			null,
			null,
			null,
			null,
			"updated_at, command_id",
		).use { cursor ->
			while (cursor.moveToNext()) {
				val delivery =
					PhoneNotificationCommandDelivery(
						commandId = cursor.getString(cursor.getColumnIndexOrThrow("command_id")),
						status = cursor.getString(cursor.getColumnIndexOrThrow("status")),
						notificationId = cursor.getInt(cursor.getColumnIndexOrThrow("notification_id")),
						updatedAt = cursor.getLong(cursor.getColumnIndexOrThrow("updated_at")),
					)
				result[delivery.commandId] = delivery
			}
		}
		return result
	}

	fun markPhoneNotificationCommandAwaiting(
		commandId: String,
		notificationId: Int,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		val values =
			ContentValues().apply {
				put("command_id", commandId)
				put("status", "awaiting")
				put("notification_id", notificationId)
				put("updated_at", now)
			}
		return writableDatabase.insertWithOnConflict(
			"phone_notification_command_delivery",
			null,
			values,
			SQLiteDatabase.CONFLICT_IGNORE,
		) != -1L
	}

	fun claimPhoneNotificationCommand(
		commandId: String,
		now: Long = System.currentTimeMillis(),
	): Boolean =
		writableDatabase.update(
			"phone_notification_command_delivery",
			ContentValues().apply {
				put("status", "processing")
				put("updated_at", now)
			},
			"command_id = ? AND status = 'awaiting'",
			arrayOf(commandId),
		) == 1

	fun markPhoneNotificationCommandReported(
		commandId: String,
		notificationId: Int,
		now: Long = System.currentTimeMillis(),
	) {
		writableDatabase.execSQL(
			"""INSERT INTO phone_notification_command_delivery(command_id, status, notification_id, updated_at)
			   VALUES (?, 'reported', ?, ?)
			   ON CONFLICT(command_id) DO UPDATE SET status = 'reported', updated_at = excluded.updated_at""",
			arrayOf<Any>(commandId, notificationId, now),
		)
	}

	fun removePhoneNotificationCommandDelivery(commandId: String) {
		writableDatabase.delete("phone_notification_command_delivery", "command_id = ?", arrayOf(commandId))
	}

	fun phoneDeviceCommandDeliveries(): Map<String, PhoneDeviceCommandDelivery> {
		val result = LinkedHashMap<String, PhoneDeviceCommandDelivery>()
		readableDatabase.query(
			"phone_device_command_delivery",
			null,
			null,
			null,
			null,
			null,
			"updated_at, command_id",
		).use { cursor ->
			while (cursor.moveToNext()) {
				val delivery =
					PhoneDeviceCommandDelivery(
						commandId = cursor.getString(cursor.getColumnIndexOrThrow("command_id")),
						status = cursor.getString(cursor.getColumnIndexOrThrow("status")),
						notificationId = cursor.getInt(cursor.getColumnIndexOrThrow("notification_id")),
						updatedAt = cursor.getLong(cursor.getColumnIndexOrThrow("updated_at")),
					)
				result[delivery.commandId] = delivery
			}
		}
		return result
	}

	fun markPhoneDeviceCommandAwaiting(
		commandId: String,
		notificationId: Int,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		val values =
			ContentValues().apply {
				put("command_id", commandId)
				put("status", "awaiting")
				put("notification_id", notificationId)
				put("updated_at", now)
			}
		return writableDatabase.insertWithOnConflict(
			"phone_device_command_delivery",
			null,
			values,
			SQLiteDatabase.CONFLICT_IGNORE,
		) != -1L
	}

	fun claimPhoneDeviceCommand(
		commandId: String,
		now: Long = System.currentTimeMillis(),
	): Boolean =
		writableDatabase.update(
			"phone_device_command_delivery",
			ContentValues().apply {
				put("status", "processing")
				put("updated_at", now)
			},
			"command_id = ? AND status = 'awaiting'",
			arrayOf(commandId),
		) == 1

	fun releasePhoneDeviceCommand(
		commandId: String,
		now: Long = System.currentTimeMillis(),
	): Boolean =
		writableDatabase.update(
			"phone_device_command_delivery",
			ContentValues().apply {
				put("status", "awaiting")
				put("updated_at", now)
			},
			"command_id = ? AND status = 'processing'",
			arrayOf(commandId),
		) == 1

	fun markPhoneDeviceCommandReported(
		commandId: String,
		notificationId: Int,
		now: Long = System.currentTimeMillis(),
	) {
		writableDatabase.execSQL(
			"""INSERT INTO phone_device_command_delivery(command_id, status, notification_id, updated_at)
			   VALUES (?, 'reported', ?, ?)
			   ON CONFLICT(command_id) DO UPDATE SET status = 'reported', updated_at = excluded.updated_at""",
			arrayOf<Any>(commandId, notificationId, now),
		)
	}

	fun removePhoneDeviceCommandDelivery(commandId: String) {
		writableDatabase.delete("phone_device_command_delivery", "command_id = ?", arrayOf(commandId))
	}

	fun preparePhoneAccessibilityRun(
		commandId: String,
		fingerprint: String,
		confirmedAt: Long?,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		require(commandId.isNotBlank() && fingerprint.isNotBlank() && now > 0)
		if (confirmedAt != null) require(confirmedAt in 1..now)
		val values =
			ContentValues().apply {
				put("command_id", commandId)
				put("fingerprint", fingerprint)
				put("status", "ready")
				put("step_index", 0)
				if (confirmedAt == null) putNull("confirmed_at") else put("confirmed_at", confirmedAt)
				put("updated_at", now)
			}
		return writableDatabase.insertWithOnConflict(
			"phone_accessibility_runs",
			null,
			values,
			SQLiteDatabase.CONFLICT_IGNORE,
		) != -1L
	}

	fun recordPhoneAccessibilityReview(
		commandId: String,
		workflowFingerprint: String,
		authorityFingerprint: String,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		require(commandId.isNotBlank() && workflowFingerprint.isNotBlank() && authorityFingerprint.isNotBlank() && now > 0)
		val database = writableDatabase
		database.beginTransaction()
		return try {
			val existingWorkflow =
				database.query(
					"phone_accessibility_reviews",
					arrayOf("workflow_fingerprint"),
					"command_id = ?",
					arrayOf(commandId),
					null,
					null,
					null,
				).use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null }
			if (existingWorkflow != null && existingWorkflow != workflowFingerprint) {
				false
			} else {
				val values =
					ContentValues().apply {
						put("command_id", commandId)
						put("workflow_fingerprint", workflowFingerprint)
						put("authority_fingerprint", authorityFingerprint)
						put("reviewed_at", now)
					}
				val stored =
					database.insertWithOnConflict(
						"phone_accessibility_reviews",
						null,
						values,
						SQLiteDatabase.CONFLICT_REPLACE,
					) != -1L
				if (stored) database.setTransactionSuccessful()
				stored
			}
		} finally {
			database.endTransaction()
		}
	}

	fun phoneAccessibilityReviewAuthority(commandId: String): String? =
		readableDatabase.query(
			"phone_accessibility_reviews",
			arrayOf("authority_fingerprint"),
			"command_id = ?",
			arrayOf(commandId),
			null,
			null,
			null,
		).use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null }

	fun claimPhoneAccessibilityRun(
		commandId: String,
		fingerprint: String,
		now: Long = System.currentTimeMillis(),
	): Boolean =
		writableDatabase.update(
			"phone_accessibility_runs",
			ContentValues().apply {
				put("status", "running")
				put("updated_at", now)
			},
			"command_id = ? AND fingerprint = ? AND status = 'ready'",
			arrayOf(commandId, fingerprint),
		) == 1

	fun advancePhoneAccessibilityRun(
		commandId: String,
		expectedStepIndex: Int,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		require(expectedStepIndex >= 0)
		return writableDatabase.update(
			"phone_accessibility_runs",
			ContentValues().apply {
				put("step_index", expectedStepIndex + 1)
				put("updated_at", now)
			},
			"command_id = ? AND status = 'running' AND step_index = ?",
			arrayOf(commandId, expectedStepIndex.toString()),
		) == 1
	}

	fun finishPhoneAccessibilityRun(
		commandId: String,
		status: String,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		require(status in PHONE_ACCESSIBILITY_TERMINAL_STATUSES)
		return writableDatabase.update(
			"phone_accessibility_runs",
			ContentValues().apply {
				put("status", status)
				put("updated_at", now)
			},
			"command_id = ? AND status IN ('ready', 'running')",
			arrayOf(commandId),
		) == 1
	}

	fun phoneAccessibilityRun(commandId: String): PhoneAccessibilityRun? =
		readableDatabase.query(
			"phone_accessibility_runs",
			null,
			"command_id = ?",
			arrayOf(commandId),
			null,
			null,
			null,
		).use { cursor -> if (cursor.moveToFirst()) cursor.phoneAccessibilityRun() else null }

	fun unfinishedPhoneAccessibilityRuns(): List<PhoneAccessibilityRun> {
		val result = mutableListOf<PhoneAccessibilityRun>()
		readableDatabase.query(
			"phone_accessibility_runs",
			null,
			"status IN ('ready', 'running')",
			null,
			null,
			null,
			"updated_at, command_id",
		).use { cursor -> while (cursor.moveToNext()) result += cursor.phoneAccessibilityRun() }
		return result
	}

	fun appendPhoneAccessibilityAudit(event: PhoneAccessibilityAuditEvent): Boolean {
		require(
			event.eventId.isNotBlank() && event.commandId.isNotBlank() && event.eventType in PHONE_ACCESSIBILITY_EVENT_TYPES &&
				event.occurredAt > 0,
		)
		val database = writableDatabase
		database.beginTransaction()
		return try {
			val previousOccurredAt =
				database.rawQuery(
					"SELECT MAX(occurred_at) FROM phone_accessibility_audit WHERE command_id = ?",
					arrayOf(event.commandId),
				).use { cursor -> if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getLong(0) else 0L }
			val occurredAt = if (previousOccurredAt >= event.occurredAt) previousOccurredAt + 1 else event.occurredAt
			val wirePayload =
				buildJsonObject {
					put("event_id", event.eventId)
					put("command_id", event.commandId)
					event.stepId?.let { put("step_id", it) }
					put("event_type", event.eventType)
					event.packageName?.let { put("package_name", it) }
					put("occurred_at", occurredAt)
					put("detail", event.detail)
				}
			val inserted =
				database.insertWithOnConflict(
					"phone_accessibility_audit",
					null,
					ContentValues().apply {
						put("event_id", event.eventId)
						put("command_id", event.commandId)
						if (event.stepId == null) putNull("step_id") else put("step_id", event.stepId)
						put("event_type", event.eventType)
						if (event.packageName == null) putNull("package_name") else put("package_name", event.packageName)
						put("occurred_at", occurredAt)
						put("payload", sensitivePayloads.encode(phoneAccessibilityAuditScope(event.eventId), wirePayload.toString()))
					},
					SQLiteDatabase.CONFLICT_IGNORE,
				) != -1L
			if (inserted) {
				check(
					enqueueOutbox(
						"phone.accessibility.audit",
						wirePayload,
						"phone-accessibility-audit-${event.eventId}",
					),
				)
				database.setTransactionSuccessful()
			}
			inserted
		} finally {
			database.endTransaction()
		}
	}

	fun phoneAccessibilityAudit(commandId: String? = null): List<PhoneAccessibilityAuditEvent> {
		val result = mutableListOf<PhoneAccessibilityAuditEvent>()
		readableDatabase.query(
			"phone_accessibility_audit",
			null,
			commandId?.let { "command_id = ?" },
			commandId?.let { arrayOf(it) },
			null,
			null,
			"occurred_at, event_id",
		).use { cursor ->
			while (cursor.moveToNext()) {
				val eventId = cursor.getString(cursor.getColumnIndexOrThrow("event_id"))
				val payload =
					Json.parseToJsonElement(
						sensitivePayloads.decode(
							phoneAccessibilityAuditScope(eventId),
							cursor.getString(cursor.getColumnIndexOrThrow("payload")),
						),
					).jsonObject
				result +=
					PhoneAccessibilityAuditEvent(
						eventId = eventId,
						commandId = cursor.getString(cursor.getColumnIndexOrThrow("command_id")),
						stepId = cursor.getStringOrNull("step_id"),
						eventType = cursor.getString(cursor.getColumnIndexOrThrow("event_type")),
						packageName = cursor.getStringOrNull("package_name"),
						occurredAt = cursor.getLong(cursor.getColumnIndexOrThrow("occurred_at")),
						detail = payload["detail"] as? JsonObject ?: JsonObject(emptyMap()),
					)
			}
		}
		return result
	}

	fun phoneAccessibilityAuditCount(): Int =
		readableDatabase.rawQuery("SELECT COUNT(*) FROM phone_accessibility_audit", null).use { cursor ->
			if (cursor.moveToFirst()) cursor.getInt(0) else 0
		}

	fun clearPhoneAccessibilityData() {
		val database = writableDatabase
		database.beginTransaction()
		try {
			database.delete("phone_accessibility_reviews", null, null)
			database.delete("phone_accessibility_runs", null, null)
			database.delete("phone_accessibility_audit", null, null)
			database.delete("outbox", "op = 'phone.accessibility.audit'", null)
			database.setTransactionSuccessful()
		} finally {
			database.endTransaction()
		}
	}

	fun clearPhoneAccessibilityDataAndEnqueuePurge(idemKey: String): Boolean {
		require(idemKey.isNotBlank())
		val database = writableDatabase
		database.beginTransaction()
		return try {
			database.delete("phone_accessibility_reviews", null, null)
			database.delete("phone_accessibility_runs", null, null)
			database.delete("phone_accessibility_audit", null, null)
			database.delete("outbox", "op IN ('phone.accessibility.audit', 'phone.accessibility.purge')", null)
			val queued = enqueueOutbox(
				"phone.accessibility.purge",
				buildJsonObject { put("scope", "all") },
				idemKey,
			)
			if (queued) database.setTransactionSuccessful()
			queued
		} finally {
			database.endTransaction()
		}
	}

	private fun Cursor.phoneAccessibilityRun(): PhoneAccessibilityRun =
		PhoneAccessibilityRun(
			commandId = getString(getColumnIndexOrThrow("command_id")),
			fingerprint = getString(getColumnIndexOrThrow("fingerprint")),
			status = getString(getColumnIndexOrThrow("status")),
			stepIndex = getInt(getColumnIndexOrThrow("step_index")),
			confirmedAt = getLongOrNull("confirmed_at"),
			updatedAt = getLong(getColumnIndexOrThrow("updated_at")),
		)

	private fun Cursor.getStringOrNull(column: String): String? {
		val index = getColumnIndexOrThrow(column)
		return if (isNull(index)) null else getString(index)
	}

	private fun Cursor.getLongOrNull(column: String): Long? {
		val index = getColumnIndexOrThrow(column)
		return if (isNull(index)) null else getLong(index)
	}

	/**
	 * Retain one context event locally and queue its Pipe write in the same
	 * transaction. Reusing an ID with different content is a programming error;
	 * reusing it with identical content is an idempotent no-op.
	 */
	fun enqueuePhoneContextObservation(
		observation: JsonObject,
		retentionDays: Int,
		idemKey: String,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		require(retentionDays in 1..365 && idemKey.isNotBlank() && now > 0)
		val id = observation["id"]?.jsonPrimitive?.content?.lowercase()?.takeIf(UUID_PATTERN::matches)
			?: error("Phone context observation ID is invalid")
		val kind = observation["kind"]?.jsonPrimitive?.content?.takeIf { it in PHONE_CONTEXT_KINDS }
			?: error("Phone context kind is invalid")
		val observedAt = observation["observedAt"]?.jsonPrimitive?.longOrNull?.takeIf { it > 0 }
			?: error("Phone context observation time is invalid")
		val payload = observation.toString()
		val database = writableDatabase
		database.beginTransaction()
		return try {
			val existing =
				database.query(
					"phone_context_observation_cache",
					arrayOf("payload"),
					"observation_id = ?",
					arrayOf(id),
					null,
					null,
					null,
				).use { cursor ->
					if (!cursor.moveToFirst()) null
					else sensitivePayloads.decode(phoneContextObservationScope(id), cursor.getString(0))
				}
			if (existing != null) {
				require(existing == payload) { "Phone context observation ID conflicts with retained content" }
				database.setTransactionSuccessful()
				return false
			}
			val expiresAt = observedAt + retentionDays * DAY_MS
			val values =
				ContentValues().apply {
					put("observation_id", id)
					put("kind", kind)
					put("observed_at", observedAt)
					put("expires_at", expiresAt)
					put("idem_key", idemKey)
					put("payload", sensitivePayloads.encode(phoneContextObservationScope(id), payload))
				}
			database.insertOrThrow("phone_context_observation_cache", null, values)
			insertOutboxOrThrow(
				database,
				"phone.context.observe",
				buildJsonObject { put("observations", JsonArray(listOf(observation))) },
				idemKey,
				now,
			)
			database.setTransactionSuccessful()
			true
		} finally {
			database.endTransaction()
		}
	}

	fun phoneContextObservation(observationId: String): PhoneContextObservationRecord? =
		readableDatabase.query(
			"phone_context_observation_cache",
			null,
			"observation_id = ?",
			arrayOf(observationId.lowercase()),
			null,
			null,
			null,
		).use { cursor -> if (cursor.moveToFirst()) readPhoneContextObservation(cursor) else null }

	fun phoneContextObservations(kind: String? = null): List<PhoneContextObservationRecord> {
		require(kind == null || kind in PHONE_CONTEXT_KINDS)
		val result = mutableListOf<PhoneContextObservationRecord>()
		readableDatabase.query(
			"phone_context_observation_cache",
			null,
			kind?.let { "kind = ?" },
			kind?.let { arrayOf(it) },
			null,
			null,
			"observed_at DESC, observation_id DESC",
		).use { cursor -> while (cursor.moveToNext()) result += readPhoneContextObservation(cursor) }
		return result
	}

	private fun readPhoneContextObservation(cursor: Cursor): PhoneContextObservationRecord {
		val id = cursor.getString(cursor.getColumnIndexOrThrow("observation_id"))
		return PhoneContextObservationRecord(
			id = id,
			kind = cursor.getString(cursor.getColumnIndexOrThrow("kind")),
			observedAt = cursor.getLong(cursor.getColumnIndexOrThrow("observed_at")),
			expiresAt = cursor.getLong(cursor.getColumnIndexOrThrow("expires_at")),
			idemKey = cursor.getString(cursor.getColumnIndexOrThrow("idem_key")),
			payload = sensitivePayloads.decode(phoneContextObservationScope(id), cursor.getString(cursor.getColumnIndexOrThrow("payload"))),
		)
	}

	fun enqueuePhoneContextConfiguration(
		payload: JsonObject,
		idemKey: String,
	): Boolean = enqueueOutbox("phone.context.configure", payload, idemKey)

	fun enqueuePhonePlaceUpsert(
		payload: JsonObject,
		idemKey: String,
	): Boolean = replacePhoneContextPlaceMutation("phone.context.place.upsert", payload, false, idemKey)

	fun enqueuePhonePlaceRemove(
		id: String,
		idemKey: String,
	): Boolean = replacePhoneContextPlaceMutation(
		"phone.context.place.remove",
		buildJsonObject { put("id", id) },
		true,
		idemKey,
	)

	private fun replacePhoneContextPlaceMutation(
		op: String,
		payload: JsonObject,
		deleted: Boolean,
		idemKey: String,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		require(op == "phone.context.place.upsert" || op == "phone.context.place.remove")
		val id = payload["id"]?.jsonPrimitive?.content?.lowercase()?.takeIf(UUID_PATTERN::matches)
			?: error("Phone context place ID is invalid")
		require(idemKey.isNotBlank() && now > 0)
		val database = writableDatabase
		database.beginTransaction()
		return try {
			val previous =
				database.query(
					"phone_context_place_pending",
					arrayOf("idem_key"),
					"place_id = ?",
					arrayOf(id),
					null,
					null,
					null,
				).use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null }
			previous?.let { database.delete("outbox", "idem_key = ?", arrayOf(it)) }
			val values =
				ContentValues().apply {
					put("place_id", id)
					put("deleted", if (deleted) 1 else 0)
					put("idem_key", idemKey)
					put("payload", sensitivePayloads.encode(phoneContextPlaceScope(id), payload.toString()))
					put("updated_at", now)
				}
			database.insertWithOnConflict("phone_context_place_pending", null, values, SQLiteDatabase.CONFLICT_REPLACE)
			insertOutboxOrThrow(database, op, payload, idemKey, now)
			database.setTransactionSuccessful()
			true
		} finally {
			database.endTransaction()
		}
	}

	fun phoneContextPendingPlaces(): List<PhoneContextPendingPlace> {
		val result = mutableListOf<PhoneContextPendingPlace>()
		readableDatabase.query(
			"phone_context_place_pending",
			null,
			null,
			null,
			null,
			null,
			"updated_at, place_id",
		).use { cursor ->
			while (cursor.moveToNext()) {
				val id = cursor.getString(cursor.getColumnIndexOrThrow("place_id"))
				result +=
					PhoneContextPendingPlace(
						id = id,
						deleted = cursor.getInt(cursor.getColumnIndexOrThrow("deleted")) != 0,
						idemKey = cursor.getString(cursor.getColumnIndexOrThrow("idem_key")),
						payload = sensitivePayloads.decode(phoneContextPlaceScope(id), cursor.getString(cursor.getColumnIndexOrThrow("payload"))),
					)
			}
		}
		return result
	}

	fun removePhoneContextPendingPlace(id: String) {
		writableDatabase.delete("phone_context_place_pending", "place_id = ?", arrayOf(id.lowercase()))
	}

	/** Delete selected retained phone context and replace unacknowledged events with one authoritative purge. */
	fun purgePhoneContext(
		scope: String,
		idemKey: String,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		require(scope in PHONE_CONTEXT_PURGE_SCOPES && idemKey.isNotBlank() && now > 0)
		val database = writableDatabase
		database.beginTransaction()
		return try {
			val selection =
				when (scope) {
					"all" -> null
					"location" -> "kind IN ('location', 'geofence')"
					"activity", "device_state" -> "kind = '$scope'"
					"places" -> "0"
					else -> error("Unsupported context purge scope")
				}
			val idemKeys = mutableListOf<String>()
			database.query("phone_context_observation_cache", arrayOf("idem_key"), selection, null, null, null, null).use { cursor ->
				while (cursor.moveToNext()) idemKeys += cursor.getString(0)
			}
			for (queuedId in idemKeys) database.delete("outbox", "idem_key = ?", arrayOf(queuedId))
			database.delete("phone_context_observation_cache", selection, null)
			val automationKinds =
				when (scope) {
					"all" -> setOf(PhoneAutomationEventKind.LOCATION, PhoneAutomationEventKind.ACTIVITY, PhoneAutomationEventKind.CHARGING, PhoneAutomationEventKind.CONNECTIVITY)
					"location" -> setOf(PhoneAutomationEventKind.LOCATION)
					"activity" -> setOf(PhoneAutomationEventKind.ACTIVITY)
					"device_state" -> setOf(PhoneAutomationEventKind.CHARGING, PhoneAutomationEventKind.CONNECTIVITY)
					else -> emptySet()
				}
			purgeAutomationEvents(database, automationKinds)
			if (scope == "all" || scope == "places") {
				database.delete("phone_context_place_pending", null, null)
				database.delete("outbox", "op IN ('phone.context.place.upsert', 'phone.context.place.remove')", null)
				database.delete("mirror", "entity = 'contextPlaces'", null)
			}
			insertOutboxOrThrow(
				database,
				"phone.context.purge",
				buildJsonObject { put("scope", scope) },
				idemKey,
				now,
			)
			database.setTransactionSuccessful()
			true
		} finally {
			database.endTransaction()
		}
	}

	fun prunePhoneContextObservations(now: Long = System.currentTimeMillis()): Int {
		require(now > 0)
		val database = writableDatabase
		database.beginTransaction()
		return try {
			val idemKeys = mutableListOf<String>()
			database.query(
				"phone_context_observation_cache",
				arrayOf("idem_key"),
				"expires_at < ?",
				arrayOf(now.toString()),
				null,
				null,
				null,
			).use { cursor -> while (cursor.moveToNext()) idemKeys += cursor.getString(0) }
			for (queuedId in idemKeys) database.delete("outbox", "idem_key = ?", arrayOf(queuedId))
			val removed = database.delete("phone_context_observation_cache", "expires_at < ?", arrayOf(now.toString()))
			database.setTransactionSuccessful()
			removed
		} finally {
			database.endTransaction()
		}
	}

	fun phoneContextDataSummary(): PhoneContextDataSummary {
		val retained =
			readableDatabase.rawQuery(
				"SELECT COUNT(*), MAX(observed_at) FROM phone_context_observation_cache",
				null,
			).use { cursor -> cursor.moveToFirst(); cursor.getInt(0) to cursor.getLong(1).takeUnless { cursor.isNull(1) } }
		val queue =
			readableDatabase.rawQuery(
				"SELECT COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0), " +
					"COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) " +
					"FROM outbox WHERE op LIKE 'phone.context.%'",
				null,
			).use { cursor -> cursor.moveToFirst(); cursor.getInt(0) to cursor.getInt(1) }
		return PhoneContextDataSummary(retained.first, queue.first, queue.second, retained.second)
	}

	fun retryFailedPhoneContextOutbox(): Int =
		writableDatabase.update(
			"outbox",
			ContentValues().apply {
				put("status", "pending")
				put("retryable", 1)
				put("attempts", 0)
				putNull("last_error")
				put("next_attempt_at", 0)
			},
			"status = 'failed' AND op LIKE 'phone.context.%'",
			null,
		)

	fun enqueuePhoneHealthConfiguration(
		payload: JsonObject,
		idemKey: String,
		discardPendingHealthData: Boolean,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		require(idemKey.isNotBlank() && now > 0)
		if (!discardPendingHealthData) return enqueueOutbox("phone.health.configure", payload, idemKey)
		val database = writableDatabase
		database.beginTransaction()
		return try {
			database.delete("outbox", "op LIKE 'phone.health.%'", null)
			purgeAutomationEvents(database, setOf(PhoneAutomationEventKind.HEALTH))
			insertOutboxOrThrow(database, "phone.health.configure", payload, idemKey, now)
			database.setTransactionSuccessful()
			true
		} finally {
			database.endTransaction()
		}
	}

	fun enqueuePhoneHealthBatch(
		payload: JsonObject,
		idemKey: String,
	): Boolean = enqueueOutbox("phone.health.batch", payload, idemKey)

	fun enqueuePhoneHealthPurge(
		payload: JsonObject,
		idemKey: String,
		discardPendingHealthData: Boolean = true,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		require(idemKey.isNotBlank() && now > 0)
		if (!discardPendingHealthData) return enqueueOutbox("phone.health.purge", payload, idemKey)
		val database = writableDatabase
		database.beginTransaction()
		return try {
			database.delete("outbox", "op IN ('phone.health.batch', 'phone.health.purge')", null)
			val subjects =
				if (payload["scope"]?.jsonPrimitive?.content == "types") {
					(payload["types"] as? JsonArray)?.map { it.jsonPrimitive.content }?.toSet()
						?: error("Health purge types are invalid")
				} else {
					null
				}
			purgeAutomationEvents(database, setOf(PhoneAutomationEventKind.HEALTH), subjects)
			insertOutboxOrThrow(database, "phone.health.purge", payload, idemKey, now)
			database.setTransactionSuccessful()
			true
		} finally {
			database.endTransaction()
		}
	}

	fun phoneHealthDataSummary(): PhoneHealthDataSummary {
		val queue =
			readableDatabase.rawQuery(
				"SELECT COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0), " +
					"COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) " +
					"FROM outbox WHERE op LIKE 'phone.health.%'",
				null,
			).use { cursor -> cursor.moveToFirst(); cursor.getInt(0) to cursor.getInt(1) }
		return PhoneHealthDataSummary(queue.first, queue.second)
	}

	fun retryFailedPhoneHealthOutbox(): Int =
		writableDatabase.update(
			"outbox",
			ContentValues().apply {
				put("status", "pending")
				put("retryable", 1)
				put("attempts", 0)
				putNull("last_error")
				put("next_attempt_at", 0)
			},
			"status = 'failed' AND op LIKE 'phone.health.%'",
			null,
		)

	// --- sync state ----------------------------------------------------------

	fun getSyncState(entity: String): SyncState? {
		val c =
			readableDatabase.query(
				"sync_state",
				arrayOf("kind", "cursor_id", "cursor_del", "cursor_upd", "version"),
				"entity = ?",
				arrayOf(entity),
				null,
				null,
				null,
			)
		c.use {
			if (!it.moveToFirst()) return null
			return SyncState(it.getString(0), it.getLong(1), it.getLong(2), it.getString(4), it.getLong(3))
		}
	}

	fun setSyncState(
		entity: String,
		kind: String,
		cursorId: Long,
		cursorDel: Long,
		version: String?,
		cursorUpd: Long = 0,
	) {
		val cv =
			ContentValues().apply {
				put("entity", entity)
				put("kind", kind)
				put("cursor_id", cursorId)
				put("cursor_del", cursorDel)
				put("cursor_upd", cursorUpd)
				put("version", version)
			}
		writableDatabase.insertWithOnConflict("sync_state", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
	}

	// --- phone automation events ------------------------------------------------

	/** Retain one immutable observation without opening a network connection. */
	fun enqueueAutomationEvent(
		event: PhoneAutomationEvent,
		now: Long = System.currentTimeMillis(),
		scheduleLocalExecution: Boolean = true,
	): Boolean {
		require(now > 0) { "Automation event queue time is invalid" }
		val database = writableDatabase
		database.beginTransaction()
		val inserted = try {
			val inserted = insertAutomationEvent(database, event, now)
			database.setTransactionSuccessful()
			inserted
		} finally {
			database.endTransaction()
		}
		if (scheduleLocalExecution && inserted && hasPendingAutomationLocalRuns()) {
			AutomationLocalExecutionWorker.enqueue(appContext)
		}
		return inserted
	}

	/**
	 * Compare a privacy-preserving source fingerprint and retain the matching
	 * initial or changed event in the same transaction. A null initial event
	 * establishes a baseline without firing rules.
	 */
	fun enqueueAutomationSourceChange(
		sourceKey: String,
		sourceKind: PhoneAutomationEventKind,
		fingerprint: String,
		initialEvent: PhoneAutomationEvent?,
		changedEvent: PhoneAutomationEvent?,
		expiresAt: Long,
		now: Long = System.currentTimeMillis(),
		sourceSubject: String? = null,
	): AutomationSourceChange {
		require(sourceKey.isNotBlank() && sourceKey.length <= MAX_AUTOMATION_SOURCE_KEY)
		require(fingerprint.isNotBlank() && fingerprint.length <= MAX_AUTOMATION_SOURCE_FINGERPRINT)
		require(now > 0 && expiresAt > now)
		require(sourceSubject == null || sourceSubject.isNotBlank() && sourceSubject.length <= 100)
		val keyHash = sourceKey.sha256()
		val stateHash = fingerprint.sha256()
		val database = writableDatabase
		database.beginTransaction()
		val change = try {
			database.delete("automation_event_source_state", "expires_at < ?", arrayOf(now.toString()))
			val previous =
				database.query(
					"automation_event_source_state",
					arrayOf("state_hash"),
					"source_key = ?",
					arrayOf(keyHash),
					null,
					null,
					null,
				).use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null }
			val event = when {
				previous == null -> initialEvent
				previous != stateHash -> changedEvent
				else -> null
			}
			val values =
				ContentValues().apply {
					put("source_key", keyHash)
					put("kind", sourceKind.wireValue)
					put("subject", sourceSubject)
					put("state_hash", stateHash)
					put("expires_at", expiresAt)
					put("updated_at", now)
				}
			database.insertWithOnConflict("automation_event_source_state", null, values, SQLiteDatabase.CONFLICT_REPLACE)
			if (event != null) check(insertAutomationEvent(database, event, now)) { "Automation source event ID was already retained" }
			database.setTransactionSuccessful()
			when {
				event != null -> AutomationSourceChange.EMITTED
				previous == null -> AutomationSourceChange.BASELINED
				else -> AutomationSourceChange.UNCHANGED
			}
		} finally {
			database.endTransaction()
		}
		if (change == AutomationSourceChange.EMITTED && hasPendingAutomationLocalRuns()) {
			AutomationLocalExecutionWorker.enqueue(appContext)
		}
		return change
	}

	fun clearAutomationSourceState(sourceKey: String): Boolean {
		require(sourceKey.isNotBlank() && sourceKey.length <= MAX_AUTOMATION_SOURCE_KEY)
		return writableDatabase.delete("automation_event_source_state", "source_key = ?", arrayOf(sourceKey.sha256())) == 1
	}

	private fun purgeAutomationEvents(
		database: SQLiteDatabase,
		kinds: Set<PhoneAutomationEventKind>,
		subjects: Set<String>? = null,
	) {
		if (kinds.isEmpty()) return
		val values = kinds.map(PhoneAutomationEventKind::wireValue).sorted()
		val placeholders = values.joinToString(",") { "?" }
		val normalizedSubjects = subjects?.map(String::trim)?.also { entries ->
			require(entries.isNotEmpty() && entries.all { it.isNotEmpty() && it.length <= 100 } && entries.distinct().size == entries.size)
		}
		val subjectClause = normalizedSubjects?.joinToString(",") { "?" }?.let { " AND subject IN ($it)" }.orEmpty()
		val arguments = (values + normalizedSubjects.orEmpty()).toTypedArray()
		val batchIds = mutableListOf<String>()
		database.query(
			true,
			"automation_event_queue",
			arrayOf("batch_id"),
			"kind IN ($placeholders)$subjectClause AND batch_id IS NOT NULL",
			arguments,
			null,
			null,
			null,
			null,
		).use { cursor -> while (cursor.moveToNext()) batchIds += cursor.getString(0) }
		for (batchId in batchIds) {
			database.delete("outbox", "op = 'automation.event.batch' AND idem_key = ?", arrayOf(batchId))
			database.update(
				"automation_event_queue",
				ContentValues().apply { putNull("batch_id") },
				"batch_id = ?",
				arrayOf(batchId),
			)
		}
		database.delete("automation_event_queue", "kind IN ($placeholders)$subjectClause", arguments)
		database.delete("automation_event_source_state", "kind IN ($placeholders)$subjectClause", arguments)
	}

	private fun insertAutomationEvent(
		database: SQLiteDatabase,
		event: PhoneAutomationEvent,
		now: Long,
	): Boolean {
		val encoded = event.wirePayload().toString()
		val expiresAt = Math.addExact(event.occurredAt, event.retentionDays * DAY_MS)
		val existing =
			database.query(
				"automation_event_queue",
				arrayOf("payload"),
				"event_id = ?",
				arrayOf(event.id),
				null,
				null,
				null,
			).use { cursor ->
				if (!cursor.moveToFirst()) null
				else sensitivePayloads.decode(automationEventPayloadScope(event.id), cursor.getString(0))
			}
		if (existing != null) {
			require(existing == encoded) { "Automation event ID conflicts with retained content" }
			return false
		}
		val values =
			ContentValues().apply {
				put("event_id", event.id)
				put("kind", event.kind.wireValue)
				put("occurred_at", event.occurredAt)
				put("observed_at", event.observedAt)
				put("expires_at", expiresAt)
				put("retention_days", event.retentionDays)
				event.subject?.let { put("subject", it) }
				put("payload", sensitivePayloads.encode(automationEventPayloadScope(event.id), encoded))
				put("created_at", now)
			}
		database.insertOrThrow("automation_event_queue", null, values)
		queueAutomationLocalRuns(database, event, now)
		return true
	}

	/** Queue every matching, cryptographically granted local rule in the same transaction as its source event. */
	private fun queueAutomationLocalRuns(
		database: SQLiteDatabase,
		event: PhoneAutomationEvent,
		now: Long,
	): Int = queueAutomationLocalRuns(database, event.toLocalAutomationEvent(), now)

	private fun queueAutomationLocalRuns(
		database: SQLiteDatabase,
		localEvent: AutomationLocalEvent,
		now: Long,
	): Int {
		val rules = automationLocalRules(database)
		if (rules.none { it.localExecution != null }) return 0
		val devicePubkey = DeviceIdentity(appContext).publicKeyBase64
		var queued = 0
		for (rule in rules) {
			if (!rule.hasVerifiedLocalGrant(devicePubkey) || !rule.matchesLocalEvent(localEvent)) continue
			val grant = checkNotNull(rule.localExecution)
			if (hasMirroredAutomationRun(database, rule.id, localEvent, devicePubkey)) continue
			val runId = localAutomationRunId(grant.id, localEvent.id)
			val prior =
				database.rawQuery(
					"SELECT MAX(created_at) FROM automation_local_runs WHERE rule_id = ? AND status <> 'skipped'",
					arrayOf(rule.id),
				).use { cursor -> if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getLong(0) else null }
			val lastFired = listOfNotNull(rule.lastFiredAt, prior).maxOrNull()
			val inCooldown = lastFired != null && now - lastFired < rule.cooldownMs
			val status = if (inCooldown) AutomationLocalRunStatus.SKIPPED else AutomationLocalRunStatus.PENDING
			val reportIdemKey = if (inCooldown) automationLocalReportIdempotencyKey(runId) else null
			val executionTime = maxOf(now, localEvent.occurredAt)
			val values =
				ContentValues().apply {
					put("run_id", runId)
					put("grant_id", grant.id)
					put("rule_id", rule.id)
					put("rule_revision", rule.revision)
					put("rule_digest", grant.ruleDigest)
					put("rule_name", rule.name)
					put("trigger_event_id", localEvent.id)
					put("trigger_kind", localEvent.kind.wireValue)
					put("occurred_at", localEvent.occurredAt)
					put(
						"trigger_payload",
						sensitivePayloads.encode(automationLocalRunTriggerScope(runId), localEvent.payload.toString()),
					)
					put(
						"action_payload",
						sensitivePayloads.encode(automationLocalRunActionScope(runId), rule.action.value.toString()),
					)
					put("status", status.wireValue)
					put("created_at", now)
					if (inCooldown) {
						put("started_at", executionTime)
						put("completed_at", executionTime)
						put("error", "cooldown")
						put("report_idem_key", reportIdemKey)
					}
					put("retention_until", Math.addExact(now, rule.retentionDays * DAY_MS))
					put("updated_at", now)
				}
			val inserted =
				database.insertWithOnConflict("automation_local_runs", null, values, SQLiteDatabase.CONFLICT_IGNORE) != -1L
			if (!inserted) continue
			queued += 1
			if (inCooldown) {
				val run = checkNotNull(automationLocalRun(database, runId))
				insertAutomationLocalRunReport(database, run)
			}
		}
		return queued
	}

	private fun automationLocalRules(database: SQLiteDatabase) =
		parseAutomationRules(
			buildList {
				database.query(
					"mirror",
					arrayOf("rowkey", "payload"),
					"entity = ?",
					arrayOf(AutomationRepository.RULES_ENTITY),
					null,
					null,
					"rowkey",
				).use { cursor ->
					while (cursor.moveToNext()) {
						val rowkey = cursor.getString(0)
						val raw = decodeMirrorPayload(AutomationRepository.RULES_ENTITY, rowkey, cursor.getString(1))
						runCatching { Json.parseToJsonElement(raw) as? JsonObject }.getOrNull()?.let(::add)
					}
				}
			},
		)

	internal fun localAutomationSchedulePlan(
		devicePubkey: String,
		now: Long = System.currentTimeMillis(),
	): AutomationLocalSchedulePlan =
		planAutomationLocalSchedule(
			rules = automationLocalRules(readableDatabase),
			todoRows = projectedRows("todos").map(JsonObject::toString),
			eventRows = projectedRows("events").map(JsonObject::toString),
			calendarLinkRows = rows("calendarLinks").values,
			deviceCalendarRows = rows("deviceCalendars").values,
			devicePubkey = devicePubkey,
			now = now,
		)

	/** Replace the durable future schedule and queue catch-up events as one SQLite commit. */
	fun reconcileAutomationLocalSchedule(
		plan: AutomationLocalSchedulePlan,
		devicePubkey: String,
		now: Long = System.currentTimeMillis(),
		scheduleLocalExecution: Boolean = true,
	): AutomationLocalScheduleReconciliation {
		require(now >= 0)
		val database = writableDatabase
		database.beginTransaction()
		val result = try {
			val previousAlarmAt =
				database.query(
					"automation_local_schedule_state",
					arrayOf("next_alarm_at"),
					"id = 1",
					null,
					null,
					null,
					null,
				).use { cursor -> if (!cursor.moveToFirst() || cursor.isNull(0)) null else cursor.getLong(0) }
			var queued = 0
			for (event in plan.due) queued += queueAutomationLocalRuns(database, event, now)
			database.delete("automation_local_schedule", null, null)
			val rules = automationLocalRules(database).associateBy { it.id }
			var scheduled = 0
			for (event in plan.future) {
				val ruleId = event.targetRuleId ?: continue
				val rule = rules[ruleId] ?: continue
				val grant = rule.localExecution ?: continue
				if (!rule.hasVerifiedLocalGrant(devicePubkey) || !rule.matchesLocalEvent(event)) continue
				if (hasLocalAutomationRun(database, ruleId, event.id) || hasMirroredAutomationRun(database, ruleId, event, devicePubkey)) continue
				val values =
					ContentValues().apply {
						put("event_id", event.id)
						put("rule_id", ruleId)
						put("grant_id", grant.id)
						put("rule_revision", grant.ruleRevision)
						put("rule_digest", grant.ruleDigest)
						put("trigger_kind", event.kind.wireValue)
						put("trigger_at", event.occurredAt)
						put(
							"trigger_payload",
							sensitivePayloads.encode(automationLocalScheduleScope(event.id), event.payload.toString()),
						)
						put("created_at", now)
						put("updated_at", now)
					}
				database.insertOrThrow("automation_local_schedule", null, values)
				scheduled += 1
			}
			val firstEventAt =
				database.rawQuery("SELECT MIN(trigger_at) FROM automation_local_schedule", null).use { cursor ->
					cursor.moveToFirst()
					if (cursor.isNull(0)) null else cursor.getLong(0)
				}
			val nextAlarmAt = listOfNotNull(firstEventAt, plan.rescanAt).minOrNull()
			val state =
				ContentValues().apply {
					put("id", 1)
					if (plan.rescanAt == null) putNull("rescan_at") else put("rescan_at", plan.rescanAt)
					if (nextAlarmAt == null) putNull("next_alarm_at") else put("next_alarm_at", nextAlarmAt)
					put("updated_at", now)
				}
			database.insertWithOnConflict("automation_local_schedule_state", null, state, SQLiteDatabase.CONFLICT_REPLACE)
			database.setTransactionSuccessful()
			AutomationLocalScheduleReconciliation(previousAlarmAt, nextAlarmAt, queued, scheduled, plan.errors)
		} finally {
			database.endTransaction()
		}
		if (scheduleLocalExecution && result.queuedRuns > 0 && hasPendingAutomationLocalRuns()) {
			AutomationLocalExecutionWorker.enqueue(appContext)
		}
		return result
	}

	fun automationLocalScheduleRows(): List<AutomationLocalScheduledRow> {
		val rows = mutableListOf<AutomationLocalScheduledRow>()
		readableDatabase.query(
			"automation_local_schedule",
			null,
			null,
			null,
			null,
			null,
			"trigger_at, event_id",
		).use { cursor ->
			while (cursor.moveToNext()) {
				val eventId = cursor.getString(cursor.getColumnIndexOrThrow("event_id"))
				rows +=
					AutomationLocalScheduledRow(
						eventId = eventId,
						ruleId = cursor.getString(cursor.getColumnIndexOrThrow("rule_id")),
						triggerAt = cursor.getLong(cursor.getColumnIndexOrThrow("trigger_at")),
						payload =
							Json.parseToJsonElement(
								sensitivePayloads.decode(
									automationLocalScheduleScope(eventId),
									cursor.getString(cursor.getColumnIndexOrThrow("trigger_payload")),
								),
							) as JsonObject,
					)
			}
		}
		return rows
	}

	private fun hasLocalAutomationRun(
		database: SQLiteDatabase,
		ruleId: String,
		eventId: String,
	): Boolean =
		database.query(
			"automation_local_runs",
			arrayOf("run_id"),
			"rule_id = ? AND trigger_event_id = ?",
			arrayOf(ruleId, eventId),
			null,
			null,
			null,
			"1",
		).use(Cursor::moveToFirst)

	private fun hasMirroredAutomationRun(
		database: SQLiteDatabase,
		ruleId: String,
		event: AutomationLocalEvent,
		devicePubkey: String,
	): Boolean {
		val coreEventId = coreAutomationTriggerEventId(event.kind, event.id, devicePubkey)
		return automationCoreRuns(database).any { it.ruleId == ruleId && it.triggerEventId == coreEventId }
	}

	/** Atomically lease one pending action before touching Android state. */
	fun claimAutomationLocalRun(now: Long = System.currentTimeMillis()): AutomationLocalRunRecord? {
		require(now > 0)
		val database = writableDatabase
		database.beginTransaction()
		try {
			val runId =
				database.query(
					"automation_local_runs",
					arrayOf("run_id"),
					"status = 'pending'",
					null,
					null,
					null,
					"created_at, run_id",
					"1",
				).use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null }
			if (runId == null) {
				database.setTransactionSuccessful()
				return null
			}
			val occurredAt =
				database.query(
					"automation_local_runs",
					arrayOf("occurred_at"),
					"run_id = ?",
					arrayOf(runId),
					null,
					null,
					null,
				).use { cursor -> check(cursor.moveToFirst()); cursor.getLong(0) }
			val changed =
				database.update(
					"automation_local_runs",
					ContentValues().apply {
						put("status", AutomationLocalRunStatus.EXECUTING.wireValue)
						put("started_at", maxOf(now, occurredAt))
						put("updated_at", now)
					},
					"run_id = ? AND status = 'pending'",
					arrayOf(runId),
				)
			check(changed == 1) { "Local automation run lease changed concurrently" }
			val run = checkNotNull(automationLocalRun(database, runId))
			database.setTransactionSuccessful()
			return run
		} finally {
			database.endTransaction()
		}
	}

	/** Complete a leased action and durably queue its Core report as one commit. */
	fun completeAutomationLocalRun(
		runId: String,
		status: AutomationLocalRunStatus,
		result: JsonObject? = null,
		error: String? = null,
		now: Long = System.currentTimeMillis(),
	): AutomationLocalRunRecord {
		require(status == AutomationLocalRunStatus.EXECUTED || status == AutomationLocalRunStatus.FAILED)
		require(now > 0 && (status != AutomationLocalRunStatus.EXECUTED || error == null))
		require(status != AutomationLocalRunStatus.FAILED || !error.isNullOrBlank())
		val database = writableDatabase
		database.beginTransaction()
		try {
			val current = checkNotNull(automationLocalRun(database, runId)) { "Local automation run not found" }
			if (current.status != AutomationLocalRunStatus.EXECUTING) {
				if (current.status == status && current.completedAt != null) {
					database.setTransactionSuccessful()
					return current
				}
				error("Local automation run is not executing")
			}
			val completedAt = maxOf(now, checkNotNull(current.startedAt))
			val reportIdemKey = automationLocalReportIdempotencyKey(runId)
			val values =
				ContentValues().apply {
					put("status", status.wireValue)
					put("completed_at", completedAt)
					if (result == null) putNull("result_payload")
					else put(
						"result_payload",
						sensitivePayloads.encode(automationLocalRunResultScope(runId), result.toString()),
					)
					if (error == null) putNull("error") else put("error", error.take(1_000))
					put("report_idem_key", reportIdemKey)
					put("updated_at", completedAt)
				}
			check(database.update("automation_local_runs", values, "run_id = ?", arrayOf(runId)) == 1)
			val completed = checkNotNull(automationLocalRun(database, runId))
			insertAutomationLocalRunReport(database, completed)
			database.setTransactionSuccessful()
			return completed
		} finally {
			database.endTransaction()
		}
	}

	/** Never repeat an action whose process died after acquiring its lease; report the uncertainty honestly. */
	fun recoverInterruptedAutomationLocalRuns(now: Long = System.currentTimeMillis()): Int {
		require(now > 0)
		val database = writableDatabase
		val interrupted = mutableListOf<String>()
		database.query(
			"automation_local_runs",
			arrayOf("run_id"),
			"status = 'executing'",
			null,
			null,
			null,
			"created_at, run_id",
		).use { cursor -> while (cursor.moveToNext()) interrupted += cursor.getString(0) }
		var recovered = 0
		for (runId in interrupted) {
			runCatching {
				completeAutomationLocalRun(
					runId,
					AutomationLocalRunStatus.FAILED,
					error = "Execution was interrupted; the action was not repeated.",
					now = now,
				)
			}.onSuccess { recovered += 1 }
		}
		return recovered
	}

	fun automationLocalRuns(): List<AutomationLocalRunRecord> {
		val out = mutableListOf<AutomationLocalRunRecord>()
		readableDatabase.query("automation_local_runs", null, null, null, null, null, "created_at, run_id").use { cursor ->
			while (cursor.moveToNext()) out += readAutomationLocalRun(cursor)
		}
		return out
	}

	fun hasPendingAutomationLocalRuns(): Boolean =
		readableDatabase.query(
			"automation_local_runs",
			arrayOf("run_id"),
			"status = 'pending'",
			null,
			null,
			null,
			null,
			"1",
		).use(Cursor::moveToFirst)

	fun isAutomationLocalRunAuthorized(
		run: AutomationLocalRunRecord,
		devicePubkey: String,
	): Boolean {
		val rule = automationLocalRules(readableDatabase).firstOrNull { it.id == run.ruleId } ?: return false
		val grant = rule.localExecution ?: return false
		if (
			grant.id != run.grantId ||
			grant.ruleRevision != run.ruleRevision ||
			grant.ruleDigest != run.ruleDigest ||
			rule.action != run.action ||
			!rule.hasVerifiedLocalGrant(devicePubkey)
		) return false
		val coreEventId = coreAutomationTriggerEventId(run.triggerKind, run.triggerEventId, devicePubkey)
		return automationCoreRuns(readableDatabase).none {
			it.ruleId == run.ruleId && it.triggerEventId == coreEventId
		}
	}

	private fun automationCoreRuns(database: SQLiteDatabase) =
		parseAutomationRuns(
			buildList {
				database.query(
					"mirror",
					arrayOf("rowkey", "payload"),
					"entity = ?",
					arrayOf(AutomationRepository.RUNS_ENTITY),
					null,
					null,
					"rowkey",
				).use { cursor ->
					while (cursor.moveToNext()) {
						val rowkey = cursor.getString(0)
						val raw = decodeMirrorPayload(AutomationRepository.RUNS_ENTITY, rowkey, cursor.getString(1))
						runCatching { Json.parseToJsonElement(raw) as? JsonObject }.getOrNull()?.let(::add)
					}
				}
			},
		)

	/** Cancel a leased run when its mirrored grant was revoked before the action began. */
	fun abandonAutomationLocalRun(
		runId: String,
		reason: String,
		now: Long = System.currentTimeMillis(),
	): Boolean =
		writableDatabase.update(
			"automation_local_runs",
			ContentValues().apply {
				put("status", AutomationLocalRunStatus.SKIPPED.wireValue)
				put("completed_at", now)
				put("error", reason.take(1_000))
				putNull("report_idem_key")
				put("updated_at", now)
			},
			"run_id = ? AND status = 'executing'",
			arrayOf(runId),
		) == 1

	fun pruneAutomationLocalRuns(now: Long = System.currentTimeMillis()): Int =
		writableDatabase.delete(
			"automation_local_runs",
			"reported_at IS NOT NULL AND retention_until < ?",
			arrayOf(now.toString()),
		)

	private fun automationLocalRun(
		database: SQLiteDatabase,
		runId: String,
	): AutomationLocalRunRecord? =
		database.query("automation_local_runs", null, "run_id = ?", arrayOf(runId), null, null, null).use { cursor ->
			if (cursor.moveToFirst()) readAutomationLocalRun(cursor) else null
		}

	private fun readAutomationLocalRun(cursor: Cursor): AutomationLocalRunRecord {
		fun string(name: String): String = cursor.getString(cursor.getColumnIndexOrThrow(name))
		fun nullableString(name: String): String? = cursor.getString(cursor.getColumnIndexOrThrow(name))
		fun long(name: String): Long = cursor.getLong(cursor.getColumnIndexOrThrow(name))
		fun nullableLong(name: String): Long? = cursor.getColumnIndexOrThrow(name).let { if (cursor.isNull(it)) null else cursor.getLong(it) }
		val runId = string("run_id")
		val trigger =
			Json.parseToJsonElement(
				sensitivePayloads.decode(automationLocalRunTriggerScope(runId), string("trigger_payload")),
			) as JsonObject
		val actionValue =
			Json.parseToJsonElement(
				sensitivePayloads.decode(automationLocalRunActionScope(runId), string("action_payload")),
			) as JsonObject
		val actionKind =
			AutomationActionKind.entries.first { it.wireValue == actionValue["kind"]?.jsonPrimitive?.content }
		val result =
			nullableString("result_payload")?.let {
				Json.parseToJsonElement(sensitivePayloads.decode(automationLocalRunResultScope(runId), it)) as JsonObject
			}
		return AutomationLocalRunRecord(
			runId = runId,
			grantId = string("grant_id"),
			ruleId = string("rule_id"),
			ruleRevision = long("rule_revision"),
			ruleDigest = string("rule_digest"),
			ruleName = string("rule_name"),
			triggerEventId = string("trigger_event_id"),
			triggerKind = AutomationTriggerKind.entries.first { it.wireValue == string("trigger_kind") },
			occurredAt = long("occurred_at"),
			triggerPayload = trigger,
			action = AutomationAction(actionKind, actionValue),
			status = AutomationLocalRunStatus.entries.first { it.wireValue == string("status") },
			startedAt = nullableLong("started_at"),
			completedAt = nullableLong("completed_at"),
			result = result,
			error = nullableString("error"),
			reportIdemKey = nullableString("report_idem_key"),
			reportedAt = nullableLong("reported_at"),
			retentionUntil = long("retention_until"),
		)
	}

	private fun insertAutomationLocalRunReport(
		database: SQLiteDatabase,
		run: AutomationLocalRunRecord,
	) {
		val status =
			when (run.status) {
				AutomationLocalRunStatus.EXECUTED -> "executed"
				AutomationLocalRunStatus.FAILED -> "failed"
				AutomationLocalRunStatus.SKIPPED -> "skipped"
				else -> error("Local automation run is not terminal")
			}
		val payload =
			buildJsonObject {
				put("grant_id", run.grantId)
				put("run_id", run.runId)
				put("rule_id", run.ruleId)
				put("rule_revision", run.ruleRevision)
				put("trigger_event_id", run.triggerEventId)
				put("trigger_kind", run.triggerKind.wireValue)
				put("occurred_at", run.occurredAt)
				put("trigger_payload", run.triggerPayload)
				put("started_at", checkNotNull(run.startedAt))
				put("completed_at", checkNotNull(run.completedAt))
				put("status", status)
				run.result?.let { put("result", it) }
				run.error?.let { put("error", it) }
			}
		val idemKey = checkNotNull(run.reportIdemKey)
		val values =
			ContentValues().apply {
				put("op", AutomationRepository.OP_LOCAL_RUN)
				put("payload", encodeOutboxPayload(AutomationRepository.OP_LOCAL_RUN, idemKey, payload.toString()))
				put("idem_key", idemKey)
				put("created_at", checkNotNull(run.completedAt))
			}
		database.insertWithOnConflict("outbox", null, values, SQLiteDatabase.CONFLICT_IGNORE)
	}

	private fun automationLocalReportIdempotencyKey(runId: String): String = "automation-local-run-$runId"

	/**
	 * Atomically assign queued observations to immutable Pipe writes. Orphaned
	 * assignments are recovered after an acknowledgement callback crash or a
	 * user-discarded failed write; Core suppresses the replay by stable event ID.
	 */
	fun flushAutomationEventBatches(
		now: Long = System.currentTimeMillis(),
		maxBatches: Int = MAX_AUTOMATION_EVENT_BATCHES_PER_FLUSH,
	): Int {
		require(now > 0 && maxBatches in 1..MAX_AUTOMATION_EVENT_BATCHES_PER_FLUSH)
		val database = writableDatabase
		database.beginTransaction()
		return try {
			database.execSQL(
				"""UPDATE automation_event_queue
					SET batch_id = NULL
					WHERE batch_id IS NOT NULL
						AND NOT EXISTS (
							SELECT 1 FROM outbox
							WHERE outbox.idem_key = automation_event_queue.batch_id
								AND outbox.op = 'automation.event.batch'
						)""",
			)
			database.delete(
				"automation_event_queue",
				"batch_id IS NULL AND expires_at < ?",
				arrayOf(now.toString()),
			)
			var batches = 0
			while (batches < maxBatches) {
				val candidates = pendingAutomationEventPayloads(database, MAX_AUTOMATION_EVENTS_PER_BATCH)
				if (candidates.isEmpty()) break
				val selected = mutableListOf<Pair<String, JsonObject>>()
				for (candidate in candidates) {
					val proposed = selected + candidate
					if (automationEventBatch(proposed.map(Pair<String, JsonObject>::second)).toString().utf8Size() > MAX_AUTOMATION_EVENT_BATCH_BYTES) {
						break
					}
					selected += candidate
				}
				check(selected.isNotEmpty()) { "Automation event exceeds the batch limit" }
				val batchId = "automation-events-${UUID.randomUUID()}"
				insertOutboxOrThrow(database, "automation.event.batch", automationEventBatch(selected.map { it.second }), batchId, now)
				val assignment = ContentValues().apply { put("batch_id", batchId) }
				for ((eventId) in selected) {
					check(database.update("automation_event_queue", assignment, "event_id = ? AND batch_id IS NULL", arrayOf(eventId)) == 1) {
						"Automation event batch assignment changed"
					}
				}
				batches++
			}
			database.setTransactionSuccessful()
			batches
		} finally {
			database.endTransaction()
		}
	}

	fun automationEventQueueStats(): AutomationEventQueueStats =
		readableDatabase.rawQuery(
			"""SELECT
				COALESCE(SUM(CASE WHEN batch_id IS NULL THEN 1 ELSE 0 END), 0),
				COALESCE(SUM(CASE WHEN batch_id IS NOT NULL THEN 1 ELSE 0 END), 0)
			FROM automation_event_queue""",
			null,
		).use { cursor ->
			cursor.moveToFirst()
			AutomationEventQueueStats(cursor.getInt(0), cursor.getInt(1))
		}

	private fun pendingAutomationEventPayloads(
		database: SQLiteDatabase,
		limit: Int,
	): List<Pair<String, JsonObject>> {
		val events = mutableListOf<Pair<String, JsonObject>>()
		database.query(
			"automation_event_queue",
			arrayOf("event_id", "payload"),
			"batch_id IS NULL",
			null,
			null,
			null,
			"occurred_at, event_id",
			limit.toString(),
		).use { cursor ->
			while (cursor.moveToNext()) {
				val id = cursor.getString(0)
				val payload = sensitivePayloads.decode(automationEventPayloadScope(id), cursor.getString(1))
				events += id to Json.parseToJsonElement(payload).jsonObject
			}
		}
		return events
	}

	private fun automationEventBatch(events: List<JsonObject>): JsonObject =
		buildJsonObject {
			put("schema_version", 1)
			put("events", JsonArray(events))
		}

	private fun String.utf8Size(): Int = toByteArray(Charsets.UTF_8).size

	// --- outbox ----------------------------------------------------------------

	fun enqueueOutbox(
		op: String,
		payload: JsonObject,
		idemKey: String,
	): Boolean {
		val reference = localReferenceForCreate(op, payload)
		val rpcReference = rpcLocalReferenceForCreate(op, payload)
		val historyProjection = sessionHistoryProjectionForMutation(op, payload)
		if (reference == null && rpcReference == null && historyProjection == null) {
			return insertOutbox(writableDatabase, op, payload, idemKey, System.currentTimeMillis())
		}
		val database = writableDatabase
		database.beginTransaction()
		return try {
			val createdAt = System.currentTimeMillis()
			if (!insertOutbox(database, op, payload, idemKey, createdAt)) return false
			if (reference != null) {
				val values =
					ContentValues().apply {
						put("entity", reference.entity)
						put("local_id", reference.localId)
						put("client_ref", reference.clientRef)
						put(
							"create_payload",
							sensitivePayloads.encode(localEntityReferenceScope(reference.entity, reference.clientRef), payload.toString()),
						)
						put("created_at", createdAt)
					}
				if (database.insertWithOnConflict("local_entity_refs", null, values, SQLiteDatabase.CONFLICT_IGNORE) == -1L) return false
			}
			if (rpcReference != null) {
				val values =
					ContentValues().apply {
						put("entity", rpcReference.first)
						put("local_id", rpcReference.second)
						put("created_at", createdAt)
				}
				if (database.insertWithOnConflict("local_rpc_entity_refs", null, values, SQLiteDatabase.CONFLICT_IGNORE) == -1L) return false
			}
			if (historyProjection != null && !insertChatHistoryProjection(database, idemKey, historyProjection, createdAt)) return false
			database.setTransactionSuccessful()
			true
		} finally {
			database.endTransaction()
		}
	}

	/**
	 * Commit a chat send/steer and remove the exact composer draft that produced
	 * it in one SQLite transaction. A queued message must never coexist with a
	 * stale restart-restored copy of its composer fields.
	 */
	fun enqueueChatComposerMutation(
		op: String,
		payload: JsonObject,
		idemKey: String,
		draftKeysToClear: Set<String>,
	): Boolean =
		enqueueChatComposerMutation(op, payload, idemKey, draftKeysToClear.associateWith { null })

	/** Commit a chat send/steer together with all resulting draft projections. */
	fun enqueueChatComposerMutation(
		op: String,
		payload: JsonObject,
		idemKey: String,
		draftUpdates: Map<String, String?>,
	): Boolean = enqueueOutboxAndReplaceDrafts(op, payload, idemKey, draftUpdates)

	fun enqueueChatComposerMutationResult(
		op: String,
		payload: JsonObject,
		idemKey: String,
		draftKeysToClear: Set<String>,
	): MirrorWriteResult = enqueueChatComposerMutationResult(op, payload, idemKey, draftKeysToClear.associateWith { null })

	fun enqueueChatComposerMutationResult(
		op: String,
		payload: JsonObject,
		idemKey: String,
		draftUpdates: Map<String, String?>,
	): MirrorWriteResult = enqueueOutboxAndReplaceDraftsResult(op, payload, idemKey, draftUpdates)

	/**
	 * Atomically queue an ordinary mutation and update its UI drafts. Mutations
	 * that require local-id or history projection rows use their domain-specific
	 * transaction instead.
	 */
	fun enqueueOutboxAndReplaceDrafts(
		op: String,
		payload: JsonObject,
		idemKey: String,
		draftUpdates: Map<String, String?>,
	): Boolean = enqueueOutboxAndReplaceDraftsResult(op, payload, idemKey, draftUpdates).committed

	fun enqueueOutboxAndReplaceDraftsResult(
		op: String,
		payload: JsonObject,
		idemKey: String,
		draftUpdates: Map<String, String?>,
	): MirrorWriteResult {
		require(localReferenceForCreate(op, payload) == null)
		require(rpcLocalReferenceForCreate(op, payload) == null)
		require(sessionHistoryProjectionForMutation(op, payload) == null)
		return captureWriteFailure("queue $op") {
			val database = writableDatabase
			database.beginTransaction()
			try {
				val committed =
					insertOutbox(database, op, payload, idemKey, System.currentTimeMillis()) &&
						replaceDraftRows(database, draftUpdates)
				if (committed) database.setTransactionSuccessful()
				committed
			} finally {
				database.endTransaction()
			}
		}
	}

	/** Queue a mutation and update encrypted form drafts in the same SQLite transaction. */
	fun enqueueOutboxAndReplaceSensitiveDrafts(
		op: String,
		payload: JsonObject,
		idemKey: String,
		draftUpdates: Map<String, String?>,
	): Boolean {
		require(localReferenceForCreate(op, payload) == null)
		require(rpcLocalReferenceForCreate(op, payload) == null)
		require(sessionHistoryProjectionForMutation(op, payload) == null)
		return runCatching {
			val database = writableDatabase
			database.beginTransaction()
			try {
				val committed =
					insertOutbox(database, op, payload, idemKey, System.currentTimeMillis()) &&
						replaceSensitiveDraftRows(database, draftUpdates)
				if (committed) database.setTransactionSuccessful()
				committed
			} finally {
				database.endTransaction()
			}
		}.getOrDefault(false)
	}

	/** Atomically replace chat history and optionally queue its causally dependent edited resend. */
	fun enqueueChatHistoryReplacement(
		replacementPayload: JsonObject,
		replacementIdemKey: String,
		removedPendingIdemKeys: Set<String>,
		draftUpdates: Map<String, String?> = emptyMap(),
	): Boolean =
		enqueueChatHistoryTransaction(
			replacementPayload,
			replacementIdemKey,
			removedPendingIdemKeys,
			null,
			null,
			draftUpdates,
		)

	/** Both writes commit locally together; the resend remains blocked until replacement acknowledgement. */
	fun enqueueChatEditAndResend(
		replacementPayload: JsonObject,
		replacementIdemKey: String,
		removedPendingIdemKeys: Set<String>,
		sendPayload: JsonObject,
		sendIdemKey: String,
		draftUpdates: Map<String, String?> = emptyMap(),
	): Boolean {
		if (sendPayload[LOCAL_OUTBOX_DEPENDENCY]?.jsonPrimitive?.content != replacementIdemKey) return false
		return enqueueChatHistoryTransaction(
			replacementPayload,
			replacementIdemKey,
			removedPendingIdemKeys,
			sendPayload,
			sendIdemKey,
			draftUpdates,
		)
	}

	private fun enqueueChatHistoryTransaction(
		replacementPayload: JsonObject,
		replacementIdemKey: String,
		removedPendingIdemKeys: Set<String>,
		sendPayload: JsonObject?,
		sendIdemKey: String?,
		draftUpdates: Map<String, String?>,
	): Boolean {
		val projection = sessionHistoryProjectionForMutation("session.replace", replacementPayload) ?: return false
		if ((sendPayload == null) != (sendIdemKey == null)) return false
		return runCatching {
			val database = writableDatabase
			database.beginTransaction()
			try {
				for (idemKey in removedPendingIdemKeys) {
					database.delete(
						"outbox",
						"idem_key = ? AND op IN ('chat.send', 'chat.steer')",
						arrayOf(idemKey),
					)
				}
				val createdAt = System.currentTimeMillis()
				val committed =
					insertOutbox(database, "session.replace", replacementPayload, replacementIdemKey, createdAt) &&
						insertChatHistoryProjection(database, replacementIdemKey, projection, createdAt) &&
						(sendPayload == null || insertOutbox(database, "chat.send", sendPayload, checkNotNull(sendIdemKey), createdAt)) &&
						replaceDraftRows(database, draftUpdates)
				if (committed) database.setTransactionSuccessful()
				committed
			} finally {
				database.endTransaction()
			}
		}.getOrDefault(false)
	}

	private fun insertChatHistoryProjection(
		database: SQLiteDatabase,
		idemKey: String,
		projection: SessionHistoryProjectionMutation,
		createdAt: Long,
	): Boolean {
		val outboxId =
			database.query("outbox", arrayOf("id"), "idem_key = ?", arrayOf(idemKey), null, null, null).use { cursor ->
				if (!cursor.moveToFirst()) return false
				cursor.getLong(0)
			}
		val values =
			ContentValues().apply {
				put("idem_key", idemKey)
				put("session_id", projection.sessionId)
				put("removed_ids", JsonArray(projection.removedIds.sorted().map(::JsonPrimitive)).toString())
				put("outbox_id", outboxId)
				put("created_at", createdAt)
			}
		return database.insertWithOnConflict("chat_history_projections", null, values, SQLiteDatabase.CONFLICT_IGNORE) != -1L ||
			database.query(
				"chat_history_projections",
				arrayOf("idem_key"),
				"idem_key = ?",
				arrayOf(idemKey),
				null,
				null,
				null,
				"1",
			).use { it.moveToFirst() }
	}

	private fun insertOutbox(
		database: SQLiteDatabase,
		op: String,
		payload: JsonObject,
		idemKey: String,
		createdAt: Long,
	): Boolean {
		val values =
			ContentValues().apply {
				put("op", op)
				put("payload", encodeOutboxPayload(op, idemKey, payload.toString()))
				put("idem_key", idemKey)
				put("created_at", createdAt)
			}
		return database.insertWithOnConflict("outbox", null, values, SQLiteDatabase.CONFLICT_IGNORE) != -1L
	}

	internal fun localEntityReferences(entity: String): List<LocalEntityReference> {
		if (entity !in setOf("todos", "events")) return emptyList()
		val references = mutableListOf<LocalEntityReference>()
		readableDatabase.query(
			"local_entity_refs",
			arrayOf("local_id", "client_ref", "create_payload", "remote_id", "canonical_seen"),
			"entity = ?",
			arrayOf(entity),
			null,
			null,
			"created_at, local_id",
		).use { cursor ->
			while (cursor.moveToNext()) {
				val localId = cursor.getInt(0)
				val clientRef = cursor.getString(1)
				val payload =
					sensitivePayloads.decode(localEntityReferenceScope(entity, clientRef), cursor.getString(2))
				val parsed = runCatching { Json.parseToJsonElement(payload).jsonObject }.getOrNull() ?: continue
				references +=
					LocalEntityReference(
						entity = entity,
						localId = localId,
						clientRef = clientRef,
						createPayload = parsed,
						remoteId = if (cursor.isNull(3)) null else cursor.getInt(3),
						canonicalSeen = cursor.getInt(4) != 0,
					)
			}
		}
		return references
	}

	internal fun remoteIdForLocal(
		entity: String,
		localId: Int,
	): Int? =
		readableDatabase.query(
			"local_entity_refs",
			arrayOf("remote_id"),
			"entity = ? AND local_id = ?",
			arrayOf(entity, localId.toString()),
			null,
			null,
			null,
		).use { cursor ->
			if (!cursor.moveToFirst() || cursor.isNull(0)) null else cursor.getInt(0)
		}

	internal fun remoteRpcIdForLocal(
		entity: String,
		localId: String,
	): String? =
		readableDatabase.query(
			"local_rpc_entity_refs",
			arrayOf("remote_id"),
			"entity = ? AND local_id = ?",
			arrayOf(entity, localId),
			null,
			null,
			null,
		).use { cursor ->
			if (!cursor.moveToFirst() || cursor.isNull(0)) null else cursor.getString(0)
		}

	internal fun hasRpcLocalEntityReference(
		entity: String,
		localId: String,
	): Boolean =
		readableDatabase.query(
			"local_rpc_entity_refs",
			arrayOf("local_id"),
			"entity = ? AND local_id = ?",
			arrayOf(entity, localId),
			null,
			null,
			null,
			"1",
		).use { it.moveToFirst() }

	internal fun hasLocalEntityReference(
		entity: String,
		localId: Int,
	): Boolean =
		readableDatabase.query(
			"local_entity_refs",
			arrayOf("local_id"),
			"entity = ? AND local_id = ?",
			arrayOf(entity, localId.toString()),
			null,
			null,
			null,
			"1",
		).use { it.moveToFirst() }

	internal fun markCanonicalEntityReferencesSeen(
		entity: String,
		remoteIds: Collection<Int>,
	) {
		if (remoteIds.isEmpty() || entity !in setOf("todos", "events")) return
		val database = writableDatabase
		database.beginTransaction()
		try {
			val values = ContentValues().apply { put("canonical_seen", 1) }
			for (remoteId in remoteIds) {
				database.update(
					"local_entity_refs",
					values,
					"entity = ? AND remote_id = ?",
					arrayOf(entity, remoteId.toString()),
				)
			}
			database.setTransactionSuccessful()
		} finally {
			database.endTransaction()
		}
	}

	/** Persist create identity reconciliation before retiring the accepted outbox row. */
	internal fun prepareOutboxAcknowledgement(
		op: String,
		idemKey: String,
		ref: JsonObject?,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		if (op == "chat.stop") {
			val item = outboxItem(idemKey) ?: return false
			val payload = runCatching(item::payloadObject).getOrNull() ?: return false
			val sessionId = payload["sessionId"]?.jsonPrimitive?.content
			val runId = payload["runId"]?.jsonPrimitive?.content
			if (sessionId == null && runId == null) return false
			val patches = mutableMapOf<String, String>()
			for ((rowkey, encoded) in rows("runs")) {
				val row = runCatching { Json.parseToJsonElement(encoded).jsonObject }.getOrNull() ?: continue
				if (row["status"]?.jsonPrimitive?.content != "running") continue
				val matches =
					(runId != null && row["id"]?.jsonPrimitive?.content == runId) ||
						(sessionId != null && row["ref_id"]?.jsonPrimitive?.content == sessionId)
				if (!matches) continue
				patches[rowkey] =
					JsonObject(
						row +
							mapOf(
								"status" to JsonPrimitive("interrupted"),
								"updated_at" to JsonPrimitive(now),
							),
					).toString()
			}
			if (patches.isNotEmpty()) upsertRows("runs", patches)
			return true
		}
		if (op == "session.clear" || op == "session.replace") {
			val values = ContentValues().apply { put("acked_at", now) }
			val updated =
				writableDatabase.update(
					"chat_history_projections",
					values,
					"idem_key = ? AND acked_at IS NULL",
					arrayOf(idemKey),
				)
			if (updated == 1) return true
			return chatHistoryProjectionsForIdemKey(idemKey)?.ackedAt != null || outboxItem(idemKey) != null
		}
		if (op == "memory.create" || op == "phone.calendar.link") {
			val item = outboxItem(idemKey) ?: return false
			val payload = runCatching(item::payloadObject).getOrNull() ?: return false
			val local = rpcLocalReferenceForCreate(op, payload) ?: return LOCAL_RPC_ENTITY_ID !in payload
			val remoteId =
				ref
					?.get(if (op == "memory.create") "id" else "linkId")
					?.jsonPrimitive
					?.content
					?.takeIf(String::isNotBlank)
					?: return false
			val values = ContentValues().apply { put("remote_id", remoteId); put("acked_at", now) }
			val mapped =
				writableDatabase.update(
					"local_rpc_entity_refs",
					values,
					"entity = ? AND local_id = ? AND remote_id IS NULL",
					arrayOf(local.first, local.second),
				) == 1 || remoteRpcIdForLocal(local.first, local.second) == remoteId
			if (!mapped) return false
			if (op == "phone.calendar.link") {
				val rawEventId = payload["event_id"]?.jsonPrimitive?.intOrNull ?: return false
				val eventId = if (rawEventId < 0) remoteIdForLocal("events", rawEventId) ?: return false else rawEventId
				val row =
					buildJsonObject {
						put("id", remoteId)
						put("provider_calendar_id", payload["provider_calendar_id"] ?: JsonPrimitive(""))
						put("provider_event_id", JsonNull)
						put("entity_type", "event")
						put("entity_id", eventId)
						put("ownership", "linked")
						put("state", ref["state"] ?: JsonPrimitive("pending_create"))
						put("conflict_json", JsonNull)
						put("created_at", now)
						put("updated_at", now)
					}
				upsertRows("calendarLinks", mapOf("calendarLinks:$remoteId" to row.toString()))
			}
			return true
		}
		val entity =
			when (op) {
				"todo.create" -> "todos"
				"event.create" -> "events"
				else -> return true
			}
		val remoteId = ref?.get("id")?.jsonPrimitive?.intOrNull ?: return false
		val item = outboxItem(idemKey) ?: return false
		val payload = runCatching(item::payloadObject).getOrNull() ?: return false
		val local = localReferenceForCreate(op, payload)
		if (local == null) return LOCAL_ENTITY_ID !in payload && LOCAL_ENTITY_REF !in payload
		val values =
			ContentValues().apply {
				put("remote_id", remoteId)
				put("acked_at", now)
			}
		return writableDatabase.update(
			"local_entity_refs",
			values,
			"entity = ? AND local_id = ? AND client_ref = ? AND remote_id IS NULL",
			arrayOf(entity, local.localId.toString(), local.clientRef),
		) == 1 || remoteIdForLocal(entity, local.localId) == remoteId
	}

	fun pendingOutbox(
		limit: Int = 50,
		now: Long = System.currentTimeMillis(),
	): List<OutboxItem> {
		val out = ArrayList<OutboxItem>()
		val c =
			readableDatabase.query(
				"outbox",
				null,
				"status = 'pending' AND next_attempt_at <= ?",
				arrayOf(now.toString()),
				null,
				null,
				"id ASC",
				"$limit",
			)
		c.use {
			while (it.moveToNext()) {
				out += readOutboxItem(it)
			}
		}
		return out
	}

	fun outboxItem(idemKey: String): OutboxItem? =
		readableDatabase.query("outbox", null, "idem_key = ?", arrayOf(idemKey), null, null, null).use {
			if (!it.moveToFirst()) return@use null
			readOutboxItem(it)
		}

	/** All durable rows for the requested operations, including delayed retries and terminal failures. */
	fun outboxForOperations(operations: Set<String>): List<OutboxItem> {
		if (operations.isEmpty()) return emptyList()
		val out = ArrayList<OutboxItem>()
		val ordered = operations.sorted()
		val placeholders = ordered.joinToString(",") { "?" }
		readableDatabase.query(
			"outbox",
			null,
			"op IN ($placeholders)",
			ordered.toTypedArray(),
			null,
			null,
			"id ASC",
		).use {
			while (it.moveToNext()) out += readOutboxItem(it)
		}
		return out
	}

	fun chatHistoryProjections(sessionId: String): List<ChatHistoryProjection> {
		val projections = mutableListOf<ChatHistoryProjection>()
		readableDatabase.query(
			"chat_history_projections",
			arrayOf("idem_key", "session_id", "removed_ids", "outbox_id", "created_at", "acked_at"),
			"session_id = ?",
			arrayOf(sessionId),
			null,
			null,
			"outbox_id",
		).use { cursor ->
			while (cursor.moveToNext()) {
				val removedIds =
					runCatching { Json.parseToJsonElement(cursor.getString(2)) as JsonArray }
						.getOrNull()
						?.mapNotNull { (it as? JsonPrimitive)?.content }
						?.toSet()
						.orEmpty()
				projections +=
					ChatHistoryProjection(
						idemKey = cursor.getString(0),
						sessionId = cursor.getString(1),
						removedIds = removedIds,
						outboxId = cursor.getLong(3),
						createdAt = cursor.getLong(4),
						ackedAt = if (cursor.isNull(5)) null else cursor.getLong(5),
					)
			}
		}
		return projections
	}

	private fun chatHistoryProjectionsForIdemKey(idemKey: String): ChatHistoryProjection? =
		readableDatabase.query(
			"chat_history_projections",
			arrayOf("session_id"),
			"idem_key = ?",
			arrayOf(idemKey),
			null,
			null,
			null,
		).use { cursor ->
			if (!cursor.moveToFirst()) null else chatHistoryProjections(cursor.getString(0)).firstOrNull { it.idemKey == idemKey }
		}

	fun pruneAcknowledgedChatHistoryProjections(
		sessionId: String,
		mirroredIds: Set<String>,
	): Int {
		val priorChatWrites = outboxForOperations(setOf("chat.send", "chat.steer"))
		var removed = 0
		for (projection in chatHistoryProjections(sessionId)) {
			if (projection.ackedAt == null || projection.removedIds.any(mirroredIds::contains)) continue
			val unresolvedPriorWrite =
				priorChatWrites.any { item ->
					if (item.id > projection.outboxId) return@any false
					val payload = runCatching(item::payloadObject).getOrNull() ?: return@any true
					payload["sessionId"]?.jsonPrimitive?.content == sessionId
				}
			if (!unresolvedPriorWrite) {
				removed += writableDatabase.delete("chat_history_projections", "idem_key = ?", arrayOf(projection.idemKey))
			}
		}
		return removed
	}

	fun hasUnresolvedPhoneCalendarEventChanges(): Boolean =
		readableDatabase.query(
			"outbox",
			arrayOf("id"),
			"op IN ('phone.calendar.event.upsert', 'phone.calendar.event.remove')",
			null,
			null,
			null,
			null,
			"1",
		).use { it.moveToFirst() }

	fun outboxAcked(idemKey: String) {
		writableDatabase.delete("outbox", "idem_key = ?", arrayOf(idemKey))
	}

	/** Atomically retire an accepted write and any operation-owned durable source rows. */
	fun completeOutboxAcknowledgement(
		op: String,
		idemKey: String,
	) {
		val database = writableDatabase
		database.beginTransaction()
		try {
			if (op == "session.clear" || op == "session.replace") {
				database.update(
					"chat_history_projections",
					ContentValues().apply { put("acked_at", System.currentTimeMillis()) },
					"idem_key = ? AND acked_at IS NULL",
					arrayOf(idemKey),
				)
			}
			if (op == "automation.event.batch") {
				database.delete("automation_event_queue", "batch_id = ?", arrayOf(idemKey))
			}
			if (op == AutomationRepository.OP_LOCAL_RUN) {
				database.update(
					"automation_local_runs",
					ContentValues().apply {
						put("reported_at", System.currentTimeMillis())
						put("updated_at", System.currentTimeMillis())
					},
					"report_idem_key = ?",
					arrayOf(idemKey),
				)
			}
			if (op == "phone.context.observe") {
				database.delete("phone_context_observation_cache", "idem_key = ?", arrayOf(idemKey))
			}
			if (op == "phone.accessibility.audit") {
				val eventId =
					database.query(
						"outbox",
						arrayOf("payload"),
						"idem_key = ?",
						arrayOf(idemKey),
						null,
						null,
						null,
					).use { cursor ->
						if (!cursor.moveToFirst()) return@use null
						runCatching {
							Json.parseToJsonElement(decodeOutboxPayload(op, idemKey, cursor.getString(0)))
								.jsonObject["event_id"]?.jsonPrimitive?.content
						}.getOrNull()
					}
				if (eventId != null) database.delete("phone_accessibility_audit", "event_id = ?", arrayOf(eventId))
			}
			if (op == "phone.notification.remove") {
				val recordId =
					database.query(
						"outbox",
						arrayOf("payload"),
						"idem_key = ?",
						arrayOf(idemKey),
						null,
						null,
						null,
					).use { cursor ->
						if (!cursor.moveToFirst()) return@use null
						runCatching {
							Json.parseToJsonElement(decodeOutboxPayload(op, idemKey, cursor.getString(0)))
								.jsonObject["id"]?.jsonPrimitive?.content
						}.getOrNull()
					}
				if (recordId != null) {
					database.delete("phone_notification_records", "record_id = ? AND active = 0", arrayOf(recordId))
				}
			}
			database.delete("outbox", "idem_key = ?", arrayOf(idemKey))
			database.setTransactionSuccessful()
		} finally {
			database.endTransaction()
		}
	}

	internal fun replaceOutboxForRecovery(
		oldIdemKey: String,
		recovery: ChatSessionRecovery,
	): Boolean {
		val values =
			ContentValues().apply {
				put("payload", recovery.payload.toString())
				put("idem_key", recovery.idemKey)
				put("attempts", 0)
				putNull("last_error")
				put("status", "pending")
				put("retryable", 1)
				put("next_attempt_at", 0)
			}
		return writableDatabase.update("outbox", values, "idem_key = ?", arrayOf(oldIdemKey)) == 1
	}

	internal fun recoverOldestMissingChatSession(newIdemKey: String): String? {
		for (item in failedOutbox()) {
			val recovery = missingChatSessionRecovery(item, item.lastError, newIdemKey) ?: continue
			if (replaceOutboxForRecovery(item.idemKey, recovery)) return recovery.staleSessionId
		}
		return null
	}

	internal fun retargetChatWrites(
		staleSessionId: String,
		replacementSessionId: String,
		recoveryIdemKey: String,
		newIdemKey: () -> String,
	): Int {
		val db = writableDatabase
		val candidates = mutableListOf<OutboxItem>()
		db.query("outbox", null, "op = 'chat.send'", null, null, null, "id ASC").use {
			while (it.moveToNext()) {
				candidates += readOutboxItem(it)
			}
		}
		var changed = 0
		db.beginTransaction()
		try {
			for (item in candidates) {
				if (item.idemKey == recoveryIdemKey) continue
				val payload = runCatching(item::payloadObject).getOrNull() ?: continue
				if ((payload["sessionId"] as? JsonPrimitive)?.content != staleSessionId) continue
				val wasRejected = item.status == "failed" && item.lastError == "session_not_found"
				if (!wasRejected && item.attempts != 0) continue
				val retargeted =
					JsonObject(
						payload
							.filterKeys { it != CHAT_RECOVERY_SESSION }
							.plus("sessionId" to JsonPrimitive(replacementSessionId)),
					)
				val values =
					ContentValues().apply {
						put("payload", retargeted.toString())
						if (wasRejected) put("idem_key", newIdemKey())
						put("attempts", 0)
						putNull("last_error")
						put("status", "pending")
						put("retryable", 1)
						put("next_attempt_at", 0)
					}
				changed += db.update("outbox", values, "id = ?", arrayOf(item.id.toString()))
			}
			db.setTransactionSuccessful()
		} finally {
			db.endTransaction()
		}
		return changed
	}

	fun outboxError(
		idemKey: String,
		error: String,
		retryable: Boolean = true,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		val db = writableDatabase
		val current =
			db.query("outbox", arrayOf("attempts", "op"), "idem_key = ?", arrayOf(idemKey), null, null, null).use {
				if (it.moveToFirst()) it.getInt(0) to it.getString(1) else return false
			}
		val attempts = current.first + 1
		val backoff = minOf(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * (1L shl minOf(attempts - 1, 10)))
		val values =
			ContentValues().apply {
				put("attempts", attempts)
				put("last_error", error)
				put("retryable", if (retryable) 1 else 0)
				put("status", if (retryable) "pending" else "failed")
				put("next_attempt_at", if (retryable) now + backoff else Long.MAX_VALUE)
			}
		db.update("outbox", values, "idem_key = ?", arrayOf(idemKey))
		val requiresContactResync = !retryable && current.second.startsWith("phone.contact.")
		if (requiresContactResync) {
			appContext.getSharedPreferences(PHONE_CONTACT_PREFERENCES, Context.MODE_PRIVATE)
				.edit().putBoolean(PHONE_CONTACT_FORCE_FULL, true).commit()
		}
		return requiresContactResync
	}

	fun failedOutbox(): List<OutboxItem> = outboxByStatus("failed")

	fun retryOutbox(idemKey: String): Boolean =
		writableDatabase.update(
			"outbox",
			ContentValues().apply {
				put("status", "pending")
				put("retryable", 1)
				put("attempts", 0)
				putNull("last_error")
				put("next_attempt_at", 0)
			},
			"idem_key = ? AND status = 'failed'",
			arrayOf(idemKey),
		) == 1

	/**
	 * The user explicitly chose the phone's version after a same-field edit
	 * conflict. Refresh its compare base from the canonical mirror and issue a
	 * fresh idempotency key; replaying the rejected key would only replay Core's
	 * stored rejection.
	 */
	fun rebaseFailedEntityConflict(
		idemKey: String,
		newIdemKey: String,
	): Boolean {
		val item = outboxItem(idemKey) ?: return false
		if (item.status != "failed" || !item.isEntityConflict()) return false
		val desired = runCatching(item::payloadObject).getOrNull() ?: return false
		val rebased = canonicalEntityPrecondition(item.op, desired) ?: return false
		return replaceFailedEntityConflict(item, rebased, newIdemKey)
	}

	/**
	 * Saving the normal todo/event editor amends an existing conflict instead of
	 * stacking another write behind a permanently rejected one. The replacement
	 * write and editor-draft retirement are one SQLite commit.
	 */
	fun amendFailedEntityConflictWithDraftUpdates(
		op: String,
		payload: JsonObject,
		newIdemKey: String,
		draftUpdates: Map<String, String?>,
	): ConflictAmendResult {
		val entity = conflictEntity(op) ?: return ConflictAmendResult.NOT_FOUND
		if (!op.endsWith(".update")) return ConflictAmendResult.NOT_FOUND
		val targetId = payload["id"]?.jsonPrimitive?.intOrNull ?: return ConflictAmendResult.NOT_FOUND
		val failed =
			failedOutbox().firstOrNull { item ->
				if (item.op != op || !item.isEntityConflict()) return@firstOrNull false
				val old = runCatching(item::payloadObject).getOrNull() ?: return@firstOrNull false
				val oldId = old["id"]?.jsonPrimitive?.intOrNull ?: return@firstOrNull false
				resolvedEntityId(entity, oldId) == resolvedEntityId(entity, targetId)
			} ?: return ConflictAmendResult.NOT_FOUND
		val amended = canonicalEntityPrecondition(op, payload) ?: return ConflictAmendResult.FAILED
		return if (replaceFailedEntityConflict(failed, amended, newIdemKey, draftUpdates)) {
			ConflictAmendResult.AMENDED
		} else {
			ConflictAmendResult.FAILED
		}
	}

	private fun canonicalEntityPrecondition(
		op: String,
		payload: JsonObject,
	): JsonObject? {
		val entity = conflictEntity(op) ?: return null
		val rawId = payload["id"]?.jsonPrimitive?.intOrNull ?: return null
		val canonicalId = resolvedEntityId(entity, rawId)
		val clean = JsonObject(payload.filterKeys { it != "ifMatch" } + ("id" to JsonPrimitive(canonicalId)))
		val canonicalRows =
			rows(entity).values.mapNotNull { encoded ->
				runCatching { Json.parseToJsonElement(encoded).jsonObject }.getOrNull()
			}
		val prepared = prepareOfflineMutation(op, clean, canonicalRows, emptyList()) { "unused" }
		val base = prepared["ifMatch"] as? JsonObject ?: return null
		return JsonObject(payload.filterKeys { it != "ifMatch" } + mapOf("id" to JsonPrimitive(rawId), "ifMatch" to base))
	}

	private fun replaceFailedEntityConflict(
		item: OutboxItem,
		payload: JsonObject,
		newIdemKey: String,
		draftUpdates: Map<String, String?> = emptyMap(),
	): Boolean =
		runCatching {
			val database = writableDatabase
			database.beginTransaction()
			try {
				val values =
					ContentValues().apply {
						put("payload", encodeOutboxPayload(item.op, newIdemKey, payload.toString()))
						put("idem_key", newIdemKey)
						put("attempts", 0)
						putNull("last_error")
						put("status", "pending")
						put("retryable", 1)
						put("next_attempt_at", 0)
					}
				val replaced =
					database.update(
						"outbox",
						values,
						"id = ? AND idem_key = ? AND status = 'failed'",
						arrayOf(item.id.toString(), item.idemKey),
					) == 1 &&
						retargetOutboxDependencies(database, item.idemKey, newIdemKey) &&
						replaceDraftRows(database, draftUpdates)
				if (replaced) database.setTransactionSuccessful()
				replaced
			} finally {
				database.endTransaction()
			}
		}.getOrDefault(false)

	private fun retargetOutboxDependencies(
		database: SQLiteDatabase,
		oldIdemKey: String,
		newIdemKey: String,
	): Boolean {
		val dependents = mutableListOf<OutboxItem>()
		database.query("outbox", null, null, null, null, null, "id ASC").use { cursor ->
			while (cursor.moveToNext()) dependents += readOutboxItem(cursor)
		}
		for (dependent in dependents) {
			val current = runCatching(dependent::payloadObject).getOrNull() ?: return false
			if (current[LOCAL_OUTBOX_DEPENDENCY]?.jsonPrimitive?.content != oldIdemKey) continue
			val changed = JsonObject(current + (LOCAL_OUTBOX_DEPENDENCY to JsonPrimitive(newIdemKey)))
			val values = ContentValues().apply { put("payload", encodeOutboxPayload(dependent.op, dependent.idemKey, changed.toString())) }
			if (database.update("outbox", values, "id = ?", arrayOf(dependent.id.toString())) != 1) return false
		}
		return true
	}

	private fun OutboxItem.isEntityConflict(): Boolean =
		(op == "todo.update" || op == "todo.delete") && lastError == "todo_conflict" ||
			(op == "event.update" || op == "event.delete") && lastError == "event_conflict"

	private fun conflictEntity(op: String): String? =
		when (op) {
			"todo.update", "todo.delete" -> "todos"
			"event.update", "event.delete" -> "events"
			else -> null
		}

	private fun resolvedEntityId(
		entity: String,
		id: Int,
	): Int = if (id < 0) remoteIdForLocal(entity, id) ?: id else id

	fun discardOutbox(idemKey: String): Boolean {
		val database = writableDatabase
		database.beginTransaction()
		return try {
			val rootFailed =
				database.query("outbox", arrayOf("idem_key"), "idem_key = ? AND status = 'failed'", arrayOf(idemKey), null, null, null)
					.use { it.moveToFirst() }
			if (!rootFailed) return false
			val items = mutableListOf<OutboxItem>()
			database.query("outbox", null, null, null, null, null, "id ASC").use { cursor ->
				while (cursor.moveToNext()) items += readOutboxItem(cursor)
			}
			val discarded = mutableSetOf(idemKey)
			do {
				val before = discarded.size
				for (item in items) {
					val dependency = runCatching { item.payloadObject()[LOCAL_OUTBOX_DEPENDENCY]?.jsonPrimitive?.content }.getOrNull()
					if (dependency in discarded) discarded += item.idemKey
				}
			} while (discarded.size != before)
			val contactDiscarded = items.any { it.idemKey in discarded && it.op.startsWith("phone.contact.") }
			for (discardedIdemKey in discarded) {
				database.delete("outbox", "idem_key = ?", arrayOf(discardedIdemKey))
				database.delete("chat_history_projections", "idem_key = ?", arrayOf(discardedIdemKey))
			}
			if (
				contactDiscarded &&
				!appContext.getSharedPreferences(PHONE_CONTACT_PREFERENCES, Context.MODE_PRIVATE)
					.edit().putBoolean(PHONE_CONTACT_FORCE_FULL, true).commit()
			) return false
			database.setTransactionSuccessful()
			true
		} finally {
			database.endTransaction()
		}
	}

	/** Internal ownership rows are derived from the verified rule mirror and may be removed regardless of retry state. */
	fun discardAutomationLocalOwnershipOutbox(idemKey: String): Boolean =
		writableDatabase.delete(
			"outbox",
			"idem_key = ? AND op IN ('automation.local.claim', 'automation.local.release')",
			arrayOf(idemKey),
		) == 1

	private fun outboxByStatus(status: String): List<OutboxItem> {
		val out = ArrayList<OutboxItem>()
		readableDatabase.query("outbox", null, "status = ?", arrayOf(status), null, null, "id ASC").use {
			while (it.moveToNext()) {
				out += readOutboxItem(it)
			}
		}
		return out
	}

	private fun readOutboxItem(cursor: Cursor): OutboxItem {
		val op = cursor.getString(cursor.getColumnIndexOrThrow("op"))
		val idemKey = cursor.getString(cursor.getColumnIndexOrThrow("idem_key"))
		return readOutboxItem(cursor, cursor.getString(cursor.getColumnIndexOrThrow("payload")), op, idemKey)
	}

	private fun readOutboxItemById(
		db: SQLiteDatabase,
		id: Long,
	): OutboxItem? =
		db.query(
			"outbox",
			arrayOf("id", "op", "idem_key", "attempts", "last_error", "status", "retryable", "next_attempt_at", "created_at"),
			"id = ?",
			arrayOf(id.toString()),
			null,
			null,
			null,
		).use { cursor ->
			if (!cursor.moveToFirst()) return@use null
			val stored = readTextInChunks(db, "outbox", "payload", "id = ?", arrayOf(id.toString())) ?: return@use null
			val op = cursor.getString(cursor.getColumnIndexOrThrow("op"))
			val idemKey = cursor.getString(cursor.getColumnIndexOrThrow("idem_key"))
			readOutboxItem(cursor, stored, op, idemKey)
		}

	private fun readOutboxItem(
		cursor: Cursor,
		storedPayload: String,
		op: String,
		idemKey: String,
	): OutboxItem {
		return OutboxItem(
			id = cursor.getLong(cursor.getColumnIndexOrThrow("id")),
			op = op,
			payload = decodeOutboxPayload(op, idemKey, storedPayload),
			idemKey = idemKey,
			attempts = cursor.getInt(cursor.getColumnIndexOrThrow("attempts")),
			lastError = cursor.getString(cursor.getColumnIndexOrThrow("last_error")),
			status = cursor.getString(cursor.getColumnIndexOrThrow("status")),
			retryable = cursor.getInt(cursor.getColumnIndexOrThrow("retryable")) != 0,
			nextAttemptAt = cursor.getLong(cursor.getColumnIndexOrThrow("next_attempt_at")),
			createdAt = cursor.getLong(cursor.getColumnIndexOrThrow("created_at")),
		)
	}

	private fun readTextInChunks(
		db: SQLiteDatabase,
		table: String,
		column: String,
		selection: String,
		selectionArgs: Array<String>,
	): String? {
		val length =
			db.rawQuery("SELECT length($column) FROM $table WHERE $selection", selectionArgs).use { cursor ->
				if (!cursor.moveToFirst() || cursor.isNull(0)) return null
				cursor.getInt(0)
			}
		if (length == 0) return ""
		val result = StringBuilder(length)
		var offset = 1
		while (offset <= length) {
			val args = arrayOf(offset.toString(), TEXT_READ_CHUNK_CHARS.toString(), *selectionArgs)
			val part =
				db.rawQuery("SELECT substr($column, ?, ?) FROM $table WHERE $selection", args).use { cursor ->
					if (!cursor.moveToFirst() || cursor.isNull(0)) return null
					cursor.getString(0)
				}
			result.append(part)
			offset += part.length
			if (part.isEmpty()) break
		}
		return result.toString()
	}

	fun saveDraft(
		key: String,
		payload: String,
	) {
		val values = ContentValues().apply {
			put("key", key)
			put("payload", payload)
			put("updated_at", System.currentTimeMillis())
		}
		writableDatabase.insertWithOnConflict("drafts", null, values, SQLiteDatabase.CONFLICT_REPLACE)
	}

	fun loadDraft(key: String): String? =
		readableDatabase.query("drafts", arrayOf("payload"), "key = ?", arrayOf(key), null, null, null).use {
			if (it.moveToFirst()) it.getString(0) else null
		}

	fun deleteDraft(key: String) {
		writableDatabase.delete("drafts", "key = ?", arrayOf(key))
	}

	/** Replace a related set of draft fields atomically. */
	fun replaceDrafts(updates: Map<String, String?>): Boolean {
		return replaceDraftsResult(updates).committed
	}

	fun replaceDraftsResult(updates: Map<String, String?>): MirrorWriteResult {
		if (updates.isEmpty()) return MirrorWriteResult.SUCCESS
		return captureWriteFailure("replace drafts") {
			val database = writableDatabase
			database.beginTransaction()
			try {
				val replaced = replaceDraftRows(database, updates)
				if (replaced) database.setTransactionSuccessful()
				replaced
			} finally {
				database.endTransaction()
			}
		}
	}

	/** Replace a related set of Keystore-encrypted form drafts atomically. */
	fun replaceSensitiveDrafts(updates: Map<String, String?>): Boolean {
		if (updates.isEmpty()) return true
		return runCatching {
			val database = writableDatabase
			database.beginTransaction()
			try {
				val replaced = replaceSensitiveDraftRows(database, updates)
				if (replaced) database.setTransactionSuccessful()
				replaced
			} finally {
				database.endTransaction()
			}
		}.getOrDefault(false)
	}

	private inline fun captureWriteFailure(
		operation: String,
		block: () -> Boolean,
	): MirrorWriteResult =
		try {
			if (block()) MirrorWriteResult.SUCCESS else MirrorWriteResult(false, MirrorWriteFailure.REJECTED)
		} catch (error: Throwable) {
			val failure = classifyWriteFailure(error)
			Log.w(TAG, "$operation failed: ${failure.name.lowercase()}", error)
			MirrorWriteResult(false, failure)
		}

	private fun classifyWriteFailure(error: Throwable): MirrorWriteFailure {
		var current: Throwable? = error
		while (current != null) {
			when (current) {
				is SQLiteDatabaseLockedException -> return MirrorWriteFailure.BUSY
				is SQLiteFullException -> return MirrorWriteFailure.STORAGE_FULL
				is SQLiteDiskIOException -> return MirrorWriteFailure.DISK_IO
			}
			val message = current.message.orEmpty()
			if (message.contains("SQLITE_BUSY", ignoreCase = true) || message.contains("database is locked", ignoreCase = true)) {
				return MirrorWriteFailure.BUSY
			}
			if (message.contains("SQLITE_FULL", ignoreCase = true) || message.contains("database or disk is full", ignoreCase = true)) {
				return MirrorWriteFailure.STORAGE_FULL
			}
			current = current.cause
		}
		return MirrorWriteFailure.UNKNOWN
	}

	fun loadSensitiveDraft(key: String): String? {
		val rowKey = sensitiveDraftRowKey(key)
		return readableDatabase.query("drafts", arrayOf("payload"), "key = ?", arrayOf(rowKey), null, null, null).use {
			if (it.moveToFirst()) sensitivePayloads.decode(sensitiveDraftScope(key), it.getString(0)) else null
		}
	}

	private fun replaceDraftRows(
		database: SQLiteDatabase,
		updates: Map<String, String?>,
	): Boolean {
		val now = System.currentTimeMillis()
		for ((key, payload) in updates) {
			if (payload == null) {
				database.delete("drafts", "key = ?", arrayOf(key))
				continue
			}
			val values =
				ContentValues().apply {
					put("key", key)
					put("payload", payload)
					put("updated_at", now)
				}
			if (database.insertWithOnConflict("drafts", null, values, SQLiteDatabase.CONFLICT_REPLACE) == -1L) return false
		}
		return true
	}

	private fun replaceSensitiveDraftRows(
		database: SQLiteDatabase,
		updates: Map<String, String?>,
	): Boolean {
		val now = System.currentTimeMillis()
		for ((key, payload) in updates) {
			val rowKey = sensitiveDraftRowKey(key)
			if (payload == null) {
				database.delete("drafts", "key = ?", arrayOf(rowKey))
				continue
			}
			val values =
				ContentValues().apply {
					put("key", rowKey)
					put("payload", sensitivePayloads.encode(sensitiveDraftScope(key), payload))
					put("updated_at", now)
				}
			if (database.insertWithOnConflict("drafts", null, values, SQLiteDatabase.CONFLICT_REPLACE) == -1L) return false
		}
		return true
	}

	fun cacheRpc(
		method: String,
		params: JsonObject,
		result: JsonElement,
	) {
		val values =
			ContentValues().apply {
				put("method", method)
				put("cache_key", params.toString())
				put("payload", result.toString())
				put("updated_at", System.currentTimeMillis())
			}
		writableDatabase.insertWithOnConflict("rpc_cache", null, values, SQLiteDatabase.CONFLICT_REPLACE)
	}

	fun cachedRpc(
		method: String,
		params: JsonObject,
	): String? =
		readableDatabase
			.query(
				"rpc_cache",
				arrayOf("payload"),
				"method = ? AND cache_key = ?",
				arrayOf(method, params.toString()),
				null,
				null,
				null,
			)
			.use { if (it.moveToFirst()) it.getString(0) else null }

	fun cachedRpcRequests(methods: Set<String>): List<Pair<String, JsonObject>> {
		if (methods.isEmpty()) return emptyList()
		val ordered = methods.sorted()
		val placeholders = ordered.joinToString(",") { "?" }
		val requests = mutableListOf<Pair<String, JsonObject>>()
		readableDatabase.query(
			"rpc_cache",
			arrayOf("method", "cache_key"),
			"method IN ($placeholders)",
			ordered.toTypedArray(),
			null,
			null,
			"method, cache_key",
		).use { cursor ->
			while (cursor.moveToNext()) {
				val params = runCatching { Json.parseToJsonElement(cursor.getString(1)).jsonObject }.getOrNull() ?: continue
				requests += cursor.getString(0) to params
			}
		}
		return requests
	}

	fun deleteCachedRpc(
		method: String,
		params: JsonObject,
	) {
		writableDatabase.delete("rpc_cache", "method = ? AND cache_key = ?", arrayOf(method, params.toString()))
	}

	data class SyncState(
		val kind: String,
		val cursorId: Long,
		val cursorDel: Long,
		val version: String?,
		val cursorUpd: Long = 0,
	)

	data class OutboxItem(
		val id: Long,
		val op: String,
		val payload: String,
		val idemKey: String,
		val attempts: Int,
		val lastError: String?,
		val status: String,
		val retryable: Boolean,
		val nextAttemptAt: Long,
		val createdAt: Long = 0,
	)

	data class PhoneNotificationSource(
		val packageName: String,
		val channelId: String,
		val appName: String,
		val channelName: String?,
		val category: String?,
		val lastSeenAt: Long,
		val observedCount: Int,
	)

	data class PhoneNotificationRecord(
		val recordId: String,
		val notificationKey: String,
		val packageName: String,
		val postTime: Long,
		val active: Boolean,
		val payload: String,
		val updatedAt: Long,
	)

	data class PhoneCalendarDataSummary(
		val calendars: Int = 0,
		val links: Int = 0,
		val importedEvents: Int = 0,
		val preservedEvents: Int = 0,
		val pendingChanges: Int = 0,
		val failedChanges: Int = 0,
	)

	data class PhoneContactSnapshotRecord(
		val contactId: String,
		val payload: String,
		val sourceUpdatedAt: Long,
		val observedAt: Long,
		val expectedProviderFingerprint: String? = null,
	)

	data class PhoneContactRemoval(val contactId: String, val expectedProviderFingerprint: String)

	data class PhoneContactProviderState(
		val contactId: String,
		val providerKeyHash: String,
		val providerReference: String,
		val sourceUpdatedAt: Long,
		val displayName: String,
		val included: Boolean,
		val selected: Boolean,
		val providerFingerprint: String?,
	)

	data class PhoneContactMutationTarget(
		val providerReference: String,
		val included: Boolean,
		val selected: Boolean,
		val providerFingerprint: String?,
	)

	data class PhoneContactSelectedReference(
		val contactId: String,
		val providerReference: String,
		val displayName: String,
	)

	data class PhoneContactSummaryState(
		val contactId: String,
		val displayName: String,
	)

	data class PhoneContactDataSummary(
		val retained: Int = 0,
		val pendingChanges: Int = 0,
		val failedChanges: Int = 0,
	)

	data class PhoneNotificationStats(
		val retained: Int = 0,
		val active: Int = 0,
		val pending: Int = 0,
		val failed: Int = 0,
		val lastCollectedAt: Long? = null,
	)

	data class PhoneNotificationCommandDelivery(
		val commandId: String,
		val status: String,
		val notificationId: Int,
		val updatedAt: Long,
	)

	private data class PhoneCalendarWriteClaim(
		val action: String,
		val desiredEtag: String,
		val status: String,
		val updatedAt: Long,
	)

	data class PhoneDeviceCommandDelivery(
		val commandId: String,
		val status: String,
		val notificationId: Int,
		val updatedAt: Long,
	)

	data class PhoneAccessibilityRun(
		val commandId: String,
		val fingerprint: String,
		val status: String,
		val stepIndex: Int,
		val confirmedAt: Long?,
		val updatedAt: Long,
	)

	data class PhoneAccessibilityAuditEvent(
		val eventId: String,
		val commandId: String,
		val stepId: String? = null,
		val eventType: String,
		val packageName: String? = null,
		val occurredAt: Long,
		val detail: JsonObject = JsonObject(emptyMap()),
	)

	data class PhoneContextObservationRecord(
		val id: String,
		val kind: String,
		val observedAt: Long,
		val expiresAt: Long,
		val idemKey: String,
		val payload: String,
	)

	data class PhoneContextDataSummary(
		val retained: Int = 0,
		val pending: Int = 0,
		val failed: Int = 0,
		val lastCollectedAt: Long? = null,
	)

	data class PhoneContextPendingPlace(
		val id: String,
		val deleted: Boolean,
		val idemKey: String,
		val payload: String,
	)

	data class PhoneHealthDataSummary(
		val pending: Int = 0,
		val failed: Int = 0,
	)

	data class AutomationEventQueueStats(
		val queued: Int = 0,
		val batched: Int = 0,
	)

	enum class AutomationSourceChange {
		BASELINED,
		UNCHANGED,
		EMITTED,
	}

	override fun close() {
		databaseLease.close()
	}

	/**
	 * Every repository, service, receiver, and activity in the app process must
	 * share Android's one SQLite connection pool for the mirror. Independent
	 * SQLiteOpenHelper instances each create their own writer pool and can time
	 * one another out even though they target the same WAL database.
	 */
	private class SharedOpenHelper(
		context: Context,
		private val owner: MirrorDb,
	) : SQLiteOpenHelper(context, NAME, null, VERSION) {
		init {
			setWriteAheadLoggingEnabled(true)
		}

		override fun onConfigure(db: SQLiteDatabase) {
			super.onConfigure(db)
			owner.configureDatabase(db)
		}

		override fun onCreate(db: SQLiteDatabase) = owner.createDatabase(db)

		override fun onUpgrade(
			db: SQLiteDatabase,
			oldVersion: Int,
			newVersion: Int,
		) = owner.upgradeDatabase(db, oldVersion, newVersion)

		override fun onOpen(db: SQLiteDatabase) {
			super.onOpen(db)
			owner.openDatabase(db)
		}
	}

	private data class SharedDatabase(
		val helper: SharedOpenHelper,
		var references: Int,
	)

	private class DatabaseLease(
		private val key: String,
		private val shared: SharedDatabase,
	) : Closeable {
		val helper: SharedOpenHelper
			get() = shared.helper

		private var closed = false

		override fun close() {
			synchronized(this) {
				if (closed) return
				closed = true
			}
			releaseDatabase(key, shared)
		}
	}

	companion object {
		private const val TAG = "MirrorDb"
		const val NAME = "mirror.db"
		private const val PHONE_CONTACT_PREFERENCES = "phone_contact_access"
		private const val PHONE_CONTACT_FORCE_FULL = "force_full_reconciliation"
		const val VERSION = 30
		private val sharedDatabases = mutableMapOf<String, SharedDatabase>()

		private fun acquireDatabase(
			context: Context,
			owner: MirrorDb,
		): DatabaseLease {
			val key = context.getDatabasePath(NAME).absolutePath
			val shared =
				synchronized(sharedDatabases) {
					sharedDatabases[key]?.also { it.references += 1 }
						?: SharedDatabase(SharedOpenHelper(context, owner), references = 1).also { sharedDatabases[key] = it }
				}
			return DatabaseLease(key, shared)
		}

		private fun releaseDatabase(
			key: String,
			shared: SharedDatabase,
		) {
			synchronized(sharedDatabases) {
				if (sharedDatabases[key] !== shared) return
				shared.references -= 1
				check(shared.references >= 0) { "Mirror database reference count underflow" }
				if (shared.references == 0) {
					sharedDatabases.remove(key)
					shared.helper.close()
				}
			}
		}

		private const val LEGACY_CACHE_MAINTENANCE = "legacy-cache-v28"
		private const val CACHE_READ_PAGE_SIZE = 64
		private const val CACHE_INLINE_PAYLOAD_CHARS = 8 * 1_024
		private const val TEXT_READ_CHUNK_CHARS = 256 * 1_024
		private const val BASE_RETRY_DELAY_MS = 2_000L
		private const val MAX_RETRY_DELAY_MS = 5 * 60_000L
		private const val DAY_MS = 24L * 60 * 60 * 1_000
		private const val PHONE_NOTIFICATION_RETENTION_MS = 30L * 24 * 60 * 60 * 1000
		private const val PHONE_CONTACT_BATCH_SIZE = 100
		private const val PHONE_CONTACT_BATCH_CONTENT_BYTES = 2 * 1_024 * 1_024 - 1_024
		private const val MAX_AUTOMATION_EVENTS_PER_BATCH = 100
		private const val MAX_AUTOMATION_EVENT_BATCH_BYTES = 4 * 1_024 * 1_024
		private const val MAX_AUTOMATION_EVENT_BATCHES_PER_FLUSH = 100
		private const val MAX_AUTOMATION_SOURCE_KEY = 2_000
		private const val MAX_AUTOMATION_SOURCE_FINGERPRINT = 512 * 1_024
		private const val SENSITIVE_DRAFT_PREFIX = "sealed-draft:"
		private val PHONE_CONTACT_FIELDS =
			setOf(
				"names",
				"phone_numbers",
				"email_addresses",
				"organizations",
				"birthdays",
				"photos",
				"relationships",
				"notes",
			)
		private val PHONE_ACCESSIBILITY_TERMINAL_STATUSES = setOf("stopped", "failed", "completed")
		private val PHONE_ACCESSIBILITY_EVENT_TYPES =
			setOf("reviewed", "confirmed", "started", "observed", "step_started", "step_succeeded", "blocked", "failed", "stopped", "completed")
		private val PHONE_CONTEXT_KINDS = setOf("location", "geofence", "activity", "device_state")
		private val PHONE_CONTEXT_PURGE_SCOPES = setOf("all", "location", "activity", "device_state", "places")
		private val UUID_PATTERN =
			Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")

		private fun mirrorPayloadScope(
			entity: String,
			rowkey: String,
		): String = "mirror:$entity:$rowkey"

		private fun recordPayloadScope(recordId: String): String = "phone-notification-record:$recordId"

		private fun outboxPayloadScope(idemKey: String): String = "phone-notification-outbox:$idemKey"

		private fun sensitiveDraftRowKey(key: String): String {
			require(key.isNotBlank()) { "Sensitive draft key is required" }
			return SENSITIVE_DRAFT_PREFIX + key.sha256()
		}

		private fun sensitiveDraftScope(key: String): String = "sensitive-draft:$key"

		private fun localEntityReferenceScope(
			entity: String,
			clientRef: String,
		): String = "local-entity-reference:$entity:$clientRef"

		private fun phoneContactProviderScope(contactId: String): String = "phone-contact-provider:$contactId"

		private fun phoneContextObservationScope(observationId: String): String = "phone-context-observation:$observationId"

		private fun automationEventPayloadScope(eventId: String): String = "automation-event:$eventId"

		private fun automationLocalRunTriggerScope(runId: String): String = "automation-local-run-trigger:$runId"

		private fun automationLocalRunActionScope(runId: String): String = "automation-local-run-action:$runId"

		private fun automationLocalRunResultScope(runId: String): String = "automation-local-run-result:$runId"

		private fun automationLocalScheduleScope(eventId: String): String = "automation-local-schedule:$eventId"

		private fun phoneContextPlaceScope(placeId: String): String = "phone-context-place:$placeId"

		private fun phoneAccessibilityAuditScope(eventId: String): String = "phone-accessibility-audit:$eventId"
	}
}

private fun String.sha256(): String =
	MessageDigest.getInstance("SHA-256").digest(toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

private fun JsonObject.encodedSize(): Int = toString().toByteArray(Charsets.UTF_8).size
