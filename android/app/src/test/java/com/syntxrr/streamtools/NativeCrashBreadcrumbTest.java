package com.syntxrr.streamtools;

import static org.junit.Assert.*;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;

public final class NativeCrashBreadcrumbTest {
    @Rule
    public final TemporaryFolder tempFolder = new TemporaryFolder();

    @Test
    public void sanitizesStreamKeysTokensAndSecretsFromCrashPayloads() {
        String raw = "java.lang.IllegalStateException: Failed pushing rtmps://live-api.tiktok.com/rtmp/stream_secret_key_999\n"
                + "Header: Authorization: Bearer superSecretTokenValue_12345\n"
                + "jwt=eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiMTIzIn0.signaturePartAbc\n"
                + "apiKey=secret_api_key_abc&jwtKey=secret_jwt_xyz";

        String cleaned = NativeCrashBreadcrumb.sanitizeCrashText(raw);

        assertFalse(cleaned.contains("stream_secret_key_999"));
        assertFalse(cleaned.contains("superSecretTokenValue_12345"));
        assertFalse(cleaned.contains("signaturePartAbc"));
        assertFalse(cleaned.contains("secret_api_key_abc"));
        assertFalse(cleaned.contains("secret_jwt_xyz"));
        assertTrue(cleaned.contains("rtmps://live-api.tiktok.com/rtmp/[REDACTED]"));
        assertTrue(cleaned.contains("Bearer [REDACTED]"));
        assertTrue(cleaned.contains("[REDACTED_JWT]"));
    }

    @Test
    public void writesReadsAndClearsCrashBreadcrumbInTargetDirectory() throws Exception {
        File crashDir = new File(tempFolder.getRoot(), NativeCrashBreadcrumb.CRASH_SUBDIR);
        RuntimeException cause = new RuntimeException("rtmp://push.example/live/secret_stream_abc");
        IllegalStateException top = new IllegalStateException("Encoder GL worker failed", cause);

        assertTrue(NativeCrashBreadcrumb.writeCrashBreadcrumb(crashDir, "GLThread-1", top, 1_765_000_000_000L));
        String read = NativeCrashBreadcrumb.readCrashBreadcrumb(crashDir);
        assertTrue(read.contains("thread=GLThread-1"));
        assertTrue(read.contains("Encoder GL worker failed"));
        assertTrue(read.contains("rtmp://push.example/live/[REDACTED]"));
        assertFalse(read.contains("secret_stream_abc"));

        assertTrue(NativeCrashBreadcrumb.clearCrashBreadcrumb(crashDir));
        assertEquals("", NativeCrashBreadcrumb.readCrashBreadcrumb(crashDir));
    }
}
