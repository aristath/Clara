package clara.app.system.health

import android.content.Context
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.records.Record
import clara.app.system.device.PhoneDeviceCommandEnvelope
import clara.app.system.device.PhoneDeviceCommandResult
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.sync.MirrorDb
import kotlinx.coroutines.CancellationException

fun interface PhoneHealthRecordWriter {
	suspend fun insert(record: Record): String
}

sealed interface PhoneHealthWriteResult {
	data class Executed(val recordId: String) : PhoneHealthWriteResult

	data class Blocked(val message: String) : PhoneHealthWriteResult
}

/** Executes only a command that was visibly reviewed and strongly authenticated on this phone. */
object PhoneHealthWriteCoordinator {
	fun command(
		context: Context,
		commandId: String,
	): PhoneDeviceCommandEnvelope? = MirrorDb(context.applicationContext).use { PhoneDeviceCommands.envelope(it, commandId) }

	fun denyReviewed(
		context: Context,
		commandId: String,
	): Boolean {
		val pending =
			MirrorDb(context.applicationContext).use {
				it.phoneDeviceCommandDeliveries()[commandId]?.status == "awaiting"
			}
		if (pending) PhoneDeviceCommands.deny(context, commandId)
		return pending
	}

	suspend fun executeReviewed(
		context: Context,
		commandId: String,
		reviewedFingerprint: String,
		biometricConfirmedAt: Long,
		now: Long = System.currentTimeMillis(),
		writer: PhoneHealthRecordWriter = AndroidPhoneHealthRecordWriter(context),
		authoritySource: suspend () -> PhoneHealthAccessState = { PhoneHealthAccess(context.applicationContext).state() },
	): PhoneHealthWriteResult {
		if (biometricConfirmedAt !in (now - BIOMETRIC_WINDOW_MS)..now) {
			return PhoneHealthWriteResult.Blocked("Strong biometric confirmation expired. Review the record again.")
		}
		val appContext = context.applicationContext
		val envelope = command(appContext, commandId)
			?: return PhoneHealthWriteResult.Blocked("This health record request is no longer available.")
		val command = envelope.command
		if (
			command.kind != "health_write" || command.confirmationPolicy != "biometric" ||
			envelope.fingerprint != reviewedFingerprint || command.healthWrite == null
		) {
			return PhoneHealthWriteResult.Blocked("This request changed after review. Ask Clara to prepare a new record.")
		}
		if (command.expiresAt <= now) return PhoneHealthWriteResult.Blocked("This health record request expired.")
		val authority = authoritySource()
		val type = command.healthWrite.recordType
		if (
			authority.availability != PhoneHealthAvailability.AVAILABLE ||
			type !in authority.effective.writeTypes ||
			authority.typeGrants[type]?.write != true
		) {
			return PhoneHealthWriteResult.Blocked("Clara does not currently have permission to write this record type.")
		}
		val claimed = MirrorDb(appContext).use { db ->
			val delivery = db.phoneDeviceCommandDeliveries()[commandId]
			delivery?.status == "awaiting" && db.claimPhoneDeviceCommand(commandId, now)
		}
		if (!claimed) return PhoneHealthWriteResult.Blocked("This health record request was already handled.")
		PhoneDeviceCommands.dismiss(appContext, commandId)
		return try {
			val record = buildPhoneHealthRecord(command.healthWrite, "$CLIENT_RECORD_PREFIX$commandId")
			val recordId = writer.insert(record).trim()
			check(recordId.isNotEmpty() && recordId.length <= 256) { "Health Connect did not return a record identifier." }
			MirrorDb(appContext).use { db ->
				PhoneDeviceCommands.report(
					appContext,
					db,
					commandId,
					PhoneDeviceCommandResult(
						status = "executed",
						message = "Record added to Health Connect.",
						healthRecordId = recordId,
					),
				)
			}
			PhoneHealthWriteResult.Executed(recordId)
		} catch (error: CancellationException) {
			MirrorDb(appContext).use { it.releasePhoneDeviceCommand(commandId) }
			throw error
		} catch (error: Throwable) {
			val message = error.safeHealthWriteMessage()
			MirrorDb(appContext).use { db ->
				PhoneDeviceCommands.report(appContext, db, commandId, PhoneDeviceCommandResult("failed", message))
			}
			PhoneHealthWriteResult.Blocked(message)
		}
	}
}

private class AndroidPhoneHealthRecordWriter(
	context: Context,
) : PhoneHealthRecordWriter {
	private val client = HealthConnectClient.getOrCreate(context.applicationContext)

	override suspend fun insert(record: Record): String =
		client.insertRecords(listOf(record)).recordIdsList.single()
}

private fun Throwable.safeHealthWriteMessage(): String =
	when (this) {
		is SecurityException -> "Health Connect permission changed before the record could be added."
		is IllegalArgumentException -> "Health Connect rejected the reviewed record."
		else -> "Health Connect could not add the record. ${message.orEmpty().trim().take(180)}".trim()
	}

private const val CLIENT_RECORD_PREFIX = "clara-health:"
private const val BIOMETRIC_WINDOW_MS = 60_000L
