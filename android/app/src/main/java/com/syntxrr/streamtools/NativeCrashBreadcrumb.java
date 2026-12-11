package com.syntxrr.streamtools;

import android.content.Context;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Lightweight, privacy-safe crash breadcrumb recorder for uncaught native exceptions.
 * Captures sanitized thread + stacktrace diagnostics into filesDir/syntxrr/last-crash.txt
 * before delegating cleanly to Android's existing UncaughtExceptionHandler.
 */
final class NativeCrashBreadcrumb {
    static final String CRASH_SUBDIR = "syntxrr";
    static final String CRASH_FILENAME = "last-crash.txt";
    private static final int MAX_BREADCRUMB_CHARS = 12_288;
    private static final int MAX_STACK_FRAMES = 40;
    private static final int MAX_CAUSE_DEPTH = 3;

    private static final AtomicBoolean INSTALLED = new AtomicBoolean(false);

    private static final Pattern RTMP_KEY_PATTERN = Pattern.compile(
            "(rtmps?://[^\\s\"'<>]+/[^\\s\"'<>/]+/)([^\\s\"'<>]+)",
            Pattern.CASE_INSENSITIVE
    );
    private static final Pattern BEARER_PATTERN = Pattern.compile(
            "(Bearer\\s+)[A-Za-z0-9._~+/=-]+",
            Pattern.CASE_INSENSITIVE
    );
    private static final Pattern JWT_PATTERN = Pattern.compile(
            "eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{4,}"
    );
    private static final Pattern SECRET_KV_PATTERN = Pattern.compile(
            "(?i)\\b(apiKey|api_key|jwtKey|jwt_key|streamKey|stream_key|access_token|refresh_token|sessionId|session_id|token|secret|password|cookie|x-api-key)(\\s*[:=]\\s*\"?)([^\"\\s,&;}{\\]]+)"
    );

    private NativeCrashBreadcrumb() { }

    static File getCrashDirectory(Context context) {
        if (context == null) return null;
        File filesDir = context.getFilesDir();
        if (filesDir == null) return null;
        return new File(filesDir, CRASH_SUBDIR);
    }

    static void install(Context context) {
        if (context == null) return;
        final File crashDir = getCrashDirectory(context.getApplicationContext());
        if (crashDir == null) return;
        if (!INSTALLED.compareAndSet(false, true)) return;

        final Thread.UncaughtExceptionHandler previous = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((thread, throwable) -> {
            try {
                writeCrashBreadcrumb(
                        crashDir,
                        thread != null ? thread.getName() : "unknown",
                        throwable,
                        System.currentTimeMillis()
                );
            } catch (Throwable ignored) {
                // Never interfere with default crash propagation.
            } finally {
                if (previous != null) {
                    previous.uncaughtException(thread, throwable);
                }
            }
        });
    }

    static String sanitizeCrashText(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        String sanitized = raw;

        Matcher rtmpMatcher = RTMP_KEY_PATTERN.matcher(sanitized);
        sanitized = rtmpMatcher.replaceAll("$1[REDACTED]");

        Matcher bearerMatcher = BEARER_PATTERN.matcher(sanitized);
        sanitized = bearerMatcher.replaceAll("$1[REDACTED]");

        Matcher jwtMatcher = JWT_PATTERN.matcher(sanitized);
        sanitized = jwtMatcher.replaceAll("[REDACTED_JWT]");

        Matcher kvMatcher = SECRET_KV_PATTERN.matcher(sanitized);
        sanitized = kvMatcher.replaceAll("$1$2[REDACTED]");

        if (sanitized.length() > MAX_BREADCRUMB_CHARS) {
            return sanitized.substring(0, MAX_BREADCRUMB_CHARS) + "\n...[truncated]";
        }
        return sanitized;
    }

    static String formatBreadcrumb(String threadName, Throwable throwable, long timestampMs) {
        SimpleDateFormat isoFormat = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        isoFormat.setTimeZone(TimeZone.getTimeZone("UTC"));
        String timestampIso = isoFormat.format(new Date(Math.max(0L, timestampMs)));

        StringBuilder sb = new StringBuilder(1024);
        sb.append("timestamp=").append(timestampIso).append('\n');
        sb.append("thread=").append(threadName == null || threadName.trim().isEmpty() ? "unknown" : threadName.trim()).append('\n');

        Throwable current = throwable;
        int depth = 0;
        while (current != null && depth <= MAX_CAUSE_DEPTH) {
            if (depth > 0) {
                sb.append("Caused by: ");
            }
            sb.append(current.getClass().getName());
            String msg = current.getMessage();
            if (msg != null && !msg.isEmpty()) {
                sb.append(": ").append(msg);
            }
            sb.append('\n');

            StackTraceElement[] frames = current.getStackTrace();
            if (frames != null) {
                int count = Math.min(frames.length, MAX_STACK_FRAMES);
                for (int i = 0; i < count; i++) {
                    sb.append("\tat ").append(frames[i]).append('\n');
                }
                if (frames.length > count) {
                    sb.append("\t... ").append(frames.length - count).append(" more frames\n");
                }
            }
            current = current.getCause();
            depth++;
        }

        return sanitizeCrashText(sb.toString());
    }

    static boolean writeCrashBreadcrumb(File crashDir, String threadName, Throwable throwable, long timestampMs) {
        if (crashDir == null || throwable == null) return false;
        if (!crashDir.exists() && !crashDir.mkdirs()) {
            return false;
        }
        File target = new File(crashDir, CRASH_FILENAME);
        String payload = formatBreadcrumb(threadName, throwable, timestampMs);
        try (FileOutputStream fos = new FileOutputStream(target, false)) {
            fos.write(payload.getBytes(StandardCharsets.UTF_8));
            fos.flush();
            return true;
        } catch (IOException ignored) {
            return false;
        }
    }

    static String readCrashBreadcrumb(File crashDir) {
        if (crashDir == null) return "";
        File target = new File(crashDir, CRASH_FILENAME);
        if (!target.isFile() || target.length() <= 0L) return "";
        long toRead = Math.min(target.length(), MAX_BREADCRUMB_CHARS * 2L);
        byte[] buffer = new byte[(int) toRead];
        try (FileInputStream fis = new FileInputStream(target)) {
            int offset = 0;
            while (offset < buffer.length) {
                int read = fis.read(buffer, offset, buffer.length - offset);
                if (read < 0) break;
                offset += read;
            }
            return offset > 0 ? sanitizeCrashText(new String(buffer, 0, offset, StandardCharsets.UTF_8)) : "";
        } catch (IOException ignored) {
            return "";
        }
    }

    static boolean clearCrashBreadcrumb(File crashDir) {
        if (crashDir == null) return false;
        File target = new File(crashDir, CRASH_FILENAME);
        return !target.exists() || target.delete();
    }

    static String readLastCrash(Context context) {
        return readCrashBreadcrumb(getCrashDirectory(context));
    }

    static boolean clearLastCrash(Context context) {
        return clearCrashBreadcrumb(getCrashDirectory(context));
    }
}
