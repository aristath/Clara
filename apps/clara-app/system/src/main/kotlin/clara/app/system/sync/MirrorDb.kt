package clara.app.system.sync

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import kotlinx.serialization.json.JsonObject

/**
 * The app's local mirror — the source of truth the UI reads.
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
) : SQLiteOpenHelper(context, NAME, null, VERSION) {
	override fun onCreate(db: SQLiteDatabase) {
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
				last_error TEXT
			)""",
		)
	}

	override fun onUpgrade(
		db: SQLiteDatabase,
		oldVersion: Int,
		newVersion: Int,
	) {
		// v0: no upgrades yet
	}

	// --- mirror rows ---------------------------------------------------------

	fun upsertRows(
		entity: String,
		rows: Map<String, String>,
	) {
		val now = System.currentTimeMillis()
		val db = writableDatabase
		db.beginTransaction()
		try {
			for ((rowkey, payload) in rows) {
				val cv =
					ContentValues().apply {
						put("entity", entity)
						put("rowkey", rowkey)
						put("payload", payload)
						put("updated_at", now)
					}
				db.insertWithOnConflict("mirror", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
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
			}
			db.setTransactionSuccessful()
		} finally {
			db.endTransaction()
		}
	}

	fun rows(entity: String): Map<String, String> {
		val out = LinkedHashMap<String, String>()
		val c = readableDatabase.query("mirror", arrayOf("rowkey", "payload"), "entity = ?", arrayOf(entity), null, null, null)
		c.use {
			while (it.moveToNext()) out[it.getString(0)] = it.getString(1)
		}
		return out
	}

	// --- sync state ----------------------------------------------------------

	fun getSyncState(entity: String): SyncState? {
		val c =
			readableDatabase.query(
				"sync_state",
				arrayOf("kind", "cursor_id", "cursor_del", "version"),
				"entity = ?",
				arrayOf(entity),
				null,
				null,
				null,
			)
		c.use {
			if (!it.moveToFirst()) return null
			return SyncState(it.getString(0), it.getLong(1), it.getLong(2), it.getString(3))
		}
	}

	fun setSyncState(
		entity: String,
		kind: String,
		cursorId: Long,
		cursorDel: Long,
		version: String?,
	) {
		val cv =
			ContentValues().apply {
				put("entity", entity)
				put("kind", kind)
				put("cursor_id", cursorId)
				put("cursor_del", cursorDel)
				put("version", version)
			}
		writableDatabase.insertWithOnConflict("sync_state", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
	}

	// --- outbox ----------------------------------------------------------------

	fun enqueueOutbox(
		op: String,
		payload: JsonObject,
		idemKey: String,
	): Boolean {
		val cv =
			ContentValues().apply {
				put("op", op)
				put("payload", payload.toString())
				put("idem_key", idemKey)
				put("created_at", System.currentTimeMillis())
			}
		return writableDatabase.insertWithOnConflict("outbox", null, cv, SQLiteDatabase.CONFLICT_IGNORE) == 1L
	}

	fun pendingOutbox(limit: Int = 50): List<OutboxItem> {
		val out = ArrayList<OutboxItem>()
		val c = readableDatabase.query("outbox", null, null, null, null, null, "id ASC", "$limit")
		c.use {
			while (it.moveToNext()) {
				out += OutboxItem(it.getLong(0), it.getString(1), it.getString(2), it.getString(3), it.getInt(4), it.getString(6))
			}
		}
		return out
	}

	fun outboxAcked(idemKey: String) {
		writableDatabase.delete("outbox", "idem_key = ?", arrayOf(idemKey))
	}

	fun outboxError(
		idemKey: String,
		error: String,
	) {
		val db = writableDatabase
		db.execSQL("UPDATE outbox SET attempts = attempts + 1, last_error = ? WHERE idem_key = ?", arrayOf(error, idemKey))
	}

	data class SyncState(
		val kind: String,
		val cursorId: Long,
		val cursorDel: Long,
		val version: String?,
	)

	data class OutboxItem(
		val id: Long,
		val op: String,
		val payload: String,
		val idemKey: String,
		val attempts: Int,
		val lastError: String?,
	)

	companion object {
		const val NAME = "mirror.db"
		const val VERSION = 1
	}
}
