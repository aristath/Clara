package clara.app.system.security

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.io.FileOutputStream
import java.nio.charset.StandardCharsets
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * App-private storage for unfinished form values that may contain credentials.
 *
 * Payloads are encrypted with a non-exportable Android Keystore key. The
 * logical draft key is authenticated as AES-GCM associated data, so encrypted
 * files cannot be exchanged between editors. Files are excluded from Android
 * backup with the rest of the application data and are erased on unpair.
 */
class SensitiveDraftStore(
	context: Context,
) {
	private val directory = File(context.applicationContext.filesDir, DIRECTORY)

	fun load(key: String): String? = loadResult(key).getOrNull()

	fun loadResult(key: String): Result<String?> = synchronized(fileLock) {
		val file = fileFor(key)
		if (!file.isFile) return@synchronized Result.success(null)
		runCatching {
			val encoded = file.readBytes()
			require(encoded.size > MAGIC.size + 1 && encoded.copyOfRange(0, MAGIC.size).contentEquals(MAGIC))
			val ivSize = encoded[MAGIC.size].toInt() and 0xff
			require(ivSize in 12..32 && encoded.size > MAGIC.size + 1 + ivSize)
			val payloadStart = MAGIC.size + 1 + ivSize
			val cipher = Cipher.getInstance(TRANSFORMATION)
			cipher.init(
				Cipher.DECRYPT_MODE,
				keystoreKey(),
				GCMParameterSpec(128, encoded.copyOfRange(MAGIC.size + 1, payloadStart)),
			)
			cipher.updateAAD(key.toByteArray(StandardCharsets.UTF_8))
			String(cipher.doFinal(encoded.copyOfRange(payloadStart, encoded.size)), StandardCharsets.UTF_8)
		}
	}

	fun save(
		key: String,
		value: String?,
	) = synchronized(fileLock) {
		val file = fileFor(key)
		if (value == null) {
			check(!file.exists() || file.delete()) { "Unable to delete sensitive draft" }
			if (directory.listFiles().isNullOrEmpty()) {
				check(!directory.exists() || directory.delete()) { "Unable to remove sensitive draft directory" }
			}
			return@synchronized
		}

		val cipher = Cipher.getInstance(TRANSFORMATION)
		cipher.init(Cipher.ENCRYPT_MODE, keystoreKey())
		cipher.updateAAD(key.toByteArray(StandardCharsets.UTF_8))
		val encrypted = cipher.doFinal(value.toByteArray(StandardCharsets.UTF_8))
		val encoded = MAGIC + byteArrayOf(cipher.iv.size.toByte()) + cipher.iv + encrypted
		check(directory.isDirectory || directory.mkdirs()) { "Unable to create sensitive draft directory" }
		atomicWrite(file, encoded)
	}

	fun clear(): Boolean = synchronized(fileLock) {
		val filesCleared = !directory.exists() || directory.deleteRecursively()
		val keyCleared = runCatching { deleteKeystoreKey(); true }.getOrDefault(false)
		filesCleared && keyCleared
	}

	private fun fileFor(key: String): File {
		require(key.isNotBlank()) { "Sensitive draft key is required" }
		val digest = MessageDigest.getInstance("SHA-256").digest(key.toByteArray(StandardCharsets.UTF_8))
		val filename =
			buildString(digest.size * 2) {
				for (byte in digest) {
					val value = byte.toInt() and 0xff
					append(HEX[value ushr 4])
					append(HEX[value and 0x0f])
				}
			}
		return File(directory, "$filename.bin")
	}

	private fun atomicWrite(
		file: File,
		bytes: ByteArray,
	) {
		val temporary = File(file.parentFile, "${file.name}.tmp")
		try {
			FileOutputStream(temporary).use { output ->
				output.write(bytes)
				output.fd.sync()
			}
			chmod(temporary)
			try {
				Files.move(
					temporary.toPath(),
					file.toPath(),
					StandardCopyOption.ATOMIC_MOVE,
					StandardCopyOption.REPLACE_EXISTING,
				)
			} catch (_: AtomicMoveNotSupportedException) {
				Files.move(temporary.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING)
			}
			chmod(file)
		} catch (error: Throwable) {
			temporary.delete()
			throw error
		}
	}

	private fun chmod(file: File) {
		file.setReadable(false, false)
		file.setWritable(false, false)
		file.setReadable(true, true)
		file.setWritable(true, true)
	}

	companion object {
		const val DIRECTORY = "sensitive-drafts"
		const val KEY_ALIAS = "clara_sensitive_drafts_aes_v1"
		private const val TRANSFORMATION = "AES/GCM/NoPadding"
		private const val HEX = "0123456789abcdef"
		private val MAGIC = byteArrayOf('C'.code.toByte(), 'S'.code.toByte(), 'D'.code.toByte(), '1'.code.toByte())
		private val keyLock = Any()
		private val fileLock = Any()

		fun clear(context: Context): Boolean = SensitiveDraftStore(context).clear()

		private fun keystoreKey(): SecretKey =
			synchronized(keyLock) {
				val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
				(store.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return@synchronized it }
				val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
				generator.init(
					KeyGenParameterSpec
						.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
						.setBlockModes(KeyProperties.BLOCK_MODE_GCM)
						.setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
						.setRandomizedEncryptionRequired(true)
						.build(),
				)
				generator.generateKey()
			}

		private fun deleteKeystoreKey() {
			synchronized(keyLock) {
				val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
				if (store.containsAlias(KEY_ALIAS)) store.deleteEntry(KEY_ALIAS)
			}
		}
	}
}
