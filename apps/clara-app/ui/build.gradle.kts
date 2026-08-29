import java.util.Properties

plugins {
	alias(libs.plugins.android.application)
	alias(libs.plugins.kotlin.android)
	alias(libs.plugins.kotlin.compose)
}

val releaseSigningFile =
	file(
		System.getenv("CLARA_ANDROID_SIGNING_PROPERTIES")
			?: "${System.getProperty("user.home")}/.config/clara/android-release.properties",
	)
val releaseSigning = Properties()
if (releaseSigningFile.isFile) releaseSigningFile.inputStream().use(releaseSigning::load)
fun releaseSigningPath(name: String) =
	releaseSigning.getProperty(name)?.trim()?.takeIf(String::isNotEmpty)?.let { configured ->
		file(configured).let { if (it.isAbsolute) it else releaseSigningFile.parentFile.resolve(it.path) }
	}
fun releaseSigningSecret(name: String) =
	releaseSigning.getProperty(name)?.takeIf(String::isNotBlank)
		?: releaseSigningPath("${name}File")?.takeIf { it.isFile }?.readText()?.trim()?.takeIf(String::isNotEmpty)
val releaseStoreFile = releaseSigningPath("storeFile")
val releaseStorePassword = releaseSigningSecret("storePassword")
val releaseKeyAlias = releaseSigning.getProperty("keyAlias")?.trim()?.takeIf(String::isNotEmpty)
val releaseKeyPassword = releaseSigningSecret("keyPassword")
val hasReleaseSigning =
	releaseStoreFile != null && releaseStorePassword != null && releaseKeyAlias != null && releaseKeyPassword != null
val claraVersionCode = providers.gradleProperty("claraVersionCode").orNull?.toInt() ?: 26_082_913
check(claraVersionCode > 0) { "claraVersionCode must be positive" }

android {
	namespace = "clara.app.ui"
	compileSdk = 36

	defaultConfig {
		applicationId = "clara.app"
		minSdk = 36
		targetSdk = 36
		versionCode = claraVersionCode
		versionName = "2026.8.29.13"
		testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
	}

	signingConfigs {
		if (hasReleaseSigning) {
			create("release") {
				storeFile = releaseStoreFile
				storePassword = releaseStorePassword
				keyAlias = releaseKeyAlias
				keyPassword = releaseKeyPassword
				enableV1Signing = false
				enableV2Signing = true
				enableV3Signing = true
				enableV4Signing = true
			}
		}
	}

	buildTypes {
		release {
			isMinifyEnabled = true
			isShrinkResources = true
			proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
			if (hasReleaseSigning) signingConfig = signingConfigs.getByName("release")
		}
	}
	packaging {
		jniLibs {
			useLegacyPackaging = false
		}
		resources {
			// bcprov and jspecify both ship an OSGi manifest — the app ignores
			// OSGi metadata, so drop it from the merged resources.
			excludes += setOf("META-INF/versions/9/OSGI-INF/MANIFEST.MF")
		}
	}
	compileOptions {
		sourceCompatibility = JavaVersion.VERSION_21
		targetCompatibility = JavaVersion.VERSION_21
	}
	kotlin {
		compilerOptions {
			jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
		}
	}
	buildFeatures {
		compose = true
		buildConfig = true
	}
}

val verifyReleaseSigning by tasks.registering {
	doLast {
		check(hasReleaseSigning) {
			"Release signing is required. Configure ${releaseSigningFile.path}; see PRODUCT.md."
		}
		check(releaseStoreFile?.isFile == true) {
			"Release keystore does not exist: $releaseStoreFile"
		}
	}
}

tasks.matching { it.name == "packageRelease" || it.name == "packageReleaseBundle" }.configureEach {
	dependsOn(verifyReleaseSigning)
}

dependencies {
	implementation(project(":system"))
	implementation(project(":core"))
	implementation(libs.kotlinx.serialization.json)
	implementation(platform(libs.compose.bom))
	implementation(libs.compose.ui)
	implementation(libs.compose.ui.graphics)
	implementation(libs.compose.ui.tooling.preview)
	implementation(libs.compose.material3)
	implementation(libs.compose.material.icons.extended)
	implementation(libs.activity.compose)
	implementation(libs.androidx.biometric)
	implementation(libs.androidx.health.connect)
	implementation(libs.zxing.core)
	implementation(libs.androidx.core.ktx)
	implementation(libs.androidx.lifecycle.runtime.ktx)
	implementation(libs.androidx.lifecycle.runtime.compose)
	implementation(libs.androidx.lifecycle.process)
	implementation(libs.androidx.camera.core)
	implementation(libs.androidx.camera.camera2)
	implementation(libs.androidx.camera.lifecycle)
	implementation(libs.androidx.camera.view)
	implementation(libs.markdown.renderer.m3)
	implementation(libs.reorderable)
	implementation(libs.document.scanner)
	implementation(libs.tesseract)
	testImplementation(libs.junit.jupiter)
	debugImplementation(libs.compose.ui.tooling)
	androidTestImplementation(platform(libs.compose.bom))
	androidTestImplementation(libs.compose.ui.test.junit4)
	androidTestImplementation(libs.androidx.test.runner)
	androidTestImplementation(libs.androidx.test.rules)
	androidTestImplementation(libs.androidx.test.junit)
	androidTestImplementation(libs.androidx.test.uiautomator)
	debugImplementation(libs.compose.ui.test.manifest)
}

tasks.withType<Test>().configureEach {
	useJUnitPlatform()
}
