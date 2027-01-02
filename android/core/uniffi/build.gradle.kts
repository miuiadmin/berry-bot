import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// Android library: the shared Berry Core client (Rust `berry-client-core`)
// over UniFFI — generated Kotlin binding + the native library
// (`jniLibs/<abi>/libberry_client_uniffi.so`, built by
// `android/scripts/build-rust.sh`) + JNA.
//
// This is the "core" the Android data layer moves onto (Berry 2.2
// `2.2-W2-05` / `2.2-W3-03`): transport, state machine, reconnect, outbox and
// SQLite persistence live in Rust; Kotlin only wraps them.
plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.android)
}

android {
    namespace = "app.berry.uniffi"
    compileSdk = 36

    defaultConfig {
        minSdk = 26
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    // `android/scripts/build-rust.sh` drops the cross-compiled libraries at
    // `src/main/jniLibs/<abi>/libberry_client_uniffi.so`; declaring the source
    // set explicitly keeps the AAR/APK packaging contract visible (the files
    // themselves stay gitignored — CI/release builds them before :app:assemble).
    sourceSets {
        getByName("main") {
            jniLibs.srcDir("src/main/jniLibs")
        }
    }

    // The generated binding uses JNA direct mapping (`Native.register`), so no
    // JNA runtime classpath scanning is needed; the `@aar` ships the Android
    // native libs JNA itself needs.
    packaging {
        resources {
            excludes += setOf("META-INF/AL2.0", "META-INF/LGPL2.1")
        }
    }

    testOptions {
        unitTests.all { test ->
            // JVM tests load the host build of the library (libberry_client_uniffi
            // .dylib/.so) when one is available; without it the native tests skip.
            val hostLibDir = (rootProject.findProperty("berryUniffiHostLibDir") as String?)
                ?: rootProject.file("../rust/target/debug").absolutePath
            test.systemProperty("jna.library.path", hostLibDir)
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation(libs.kotlinx.coroutines.core)
    api(libs.jna)

    testImplementation(libs.junit)
    testImplementation(libs.kotlin.test)
    testImplementation(libs.kotlinx.coroutines.test)
}
