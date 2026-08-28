package clara.app.system.security

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Keystore-backed authenticated encryption for sensitive values stored inside local databases. */
class SensitivePayloadCodec(
	@Suppress("UNUSED_PARAMETER") context: Context,
) {

	fun encode(
		scope: String,
		value: String,
	): String {
		require(scope.isNotBlank()) { "Sensitive payload scope is required" }
		val cipher = Cipher.getInstance(TRANSFORMATION)
		cipher.init(Cipher.ENCRYPT_MODE, keystoreKey())
		cipher.updateAAD(scope.toByteArray(StandardCharsets.UTF_8))
		val ciphertext = cipher.doFinal(value.toByteArray(StandardCharsets.UTF_8))
		val packed = byteArrayOf(cipher.iv.size.toByte()) + cipher.iv + ciphertext
		return PREFIX + Base64.encodeToString(packed, Base64.NO_WRAP)
	}

	/** Plain values are accepted only so an existing database can be migrated in place on first open. */
	fun decode(
		scope: String,
		value: String,
	): String {
		if (!isEncoded(value)) return value
		return try {
			val packed = Base64.decode(value.removePrefix(PREFIX), Base64.NO_WRAP)
			require(packed.isNotEmpty())
			val ivSize = packed[0].toInt() and 0xff
			require(ivSize in 12..32 && packed.size > 1 + ivSize)
			val payloadStart = 1 + ivSize
			val cipher = Cipher.getInstance(TRANSFORMATION)
			cipher.init(Cipher.DECRYPT_MODE, keystoreKey(), GCMParameterSpec(128, packed.copyOfRange(1, payloadStart)))
			cipher.updateAAD(scope.toByteArray(StandardCharsets.UTF_8))
			String(cipher.doFinal(packed.copyOfRange(payloadStart, packed.size)), StandardCharsets.UTF_8)
		} catch (error: Exception) {
			throw IllegalArgumentException("Sensitive payload authentication failed", error)
		}
	}

	companion object {
		const val KEY_ALIAS = "clara_sensitive_payloads_aes_v1"
		private const val PREFIX = "clara-sealed:v1:"
		private const val TRANSFORMATION = "AES/GCM/NoPadding"
		private val keyLock = Any()

		fun isEncoded(value: String): Boolean = value.startsWith(PREFIX)

		fun clear(
			@Suppress("UNUSED_PARAMETER") context: Context,
		): Boolean =
			runCatching {
				synchronized(keyLock) {
					val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
					if (store.containsAlias(KEY_ALIAS)) store.deleteEntry(KEY_ALIAS)
				}
				true
			}.getOrDefault(false)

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
	}
}
