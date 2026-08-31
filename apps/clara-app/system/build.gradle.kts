plugins {
	alias(libs.plugins.android.library)
	alias(libs.plugins.kotlin.android)
	alias(libs.plugins.kotlinx.serialization)
}

android {
	namespace = "clara.app.system"
	compileSdk = 36

	defaultConfig {
		minSdk = 36
		testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
	}

	packaging {
		resources.excludes += "META-INF/versions/9/OSGI-INF/MANIFEST.MF"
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
}

dependencies {
	implementation(project(":core"))
	implementation(libs.androidx.core.ktx)
	implementation(libs.androidx.work.runtime.ktx)
	implementation(libs.androidx.health.connect)
	implementation(libs.play.services.location)
	implementation(libs.okhttp)
	implementation(libs.kotlinx.coroutines.core)
	implementation(libs.kotlinx.serialization.json)
	implementation("org.dmfs:lib-recur:0.17.1")
	implementation(libs.bcprov.jdk18on)
	testImplementation(kotlin("test"))
	testImplementation(libs.junit.jupiter)
	testImplementation(libs.kotlinx.coroutines.test)
	androidTestImplementation(libs.androidx.test.core)
	androidTestImplementation(libs.androidx.test.runner)
	androidTestImplementation(libs.androidx.test.junit)
	androidTestImplementation("com.google.guava:guava:33.3.1-android")
}

tasks.withType<Test>().configureEach {
	useJUnitPlatform()
	// Live-box e2e is opt-in; env is passed through as-is.
	environment("CLARA_E2E_BOX", System.getenv("CLARA_E2E_BOX"))
	environment("CLARA_E2E_PIN", System.getenv("CLARA_E2E_PIN"))
}
