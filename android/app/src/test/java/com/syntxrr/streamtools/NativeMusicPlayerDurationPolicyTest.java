package com.syntxrr.streamtools;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class NativeMusicPlayerDurationPolicyTest {

    @Test
    public void sanitizeMinimumDurationMsClampsInvalidNegativeAndExcessiveValues() {
        assertEquals(0L, NativeMusicPlayer.sanitizeMinimumDurationMs(Double.NaN));
        assertEquals(0L, NativeMusicPlayer.sanitizeMinimumDurationMs(Double.POSITIVE_INFINITY));
        assertEquals(0L, NativeMusicPlayer.sanitizeMinimumDurationMs(Double.NEGATIVE_INFINITY));
        assertEquals(0L, NativeMusicPlayer.sanitizeMinimumDurationMs(-5000.0));
        assertEquals(0L, NativeMusicPlayer.sanitizeMinimumDurationMs(0.0));
        assertEquals(45_000L, NativeMusicPlayer.sanitizeMinimumDurationMs(45_000.4));
        assertEquals(
                NativeMusicPlayer.MAX_MINIMUM_DURATION_MS,
                NativeMusicPlayer.sanitizeMinimumDurationMs(99_999_999_999.0)
        );
        assertEquals(0L, NativeMusicPlayer.sanitizeMinimumDurationMs(-10L));
        assertEquals(
                NativeMusicPlayer.MAX_MINIMUM_DURATION_MS,
                NativeMusicPlayer.sanitizeMinimumDurationMs(NativeMusicPlayer.MAX_MINIMUM_DURATION_MS + 5000L)
        );
    }

    @Test
    public void shortRemoteActualDurationIsRejectedBeforeStart() {
        assertTrue(NativeMusicPlayer.shouldRejectForMinimumDuration(30_000L, 45_000L));
        assertTrue(NativeMusicPlayer.shouldRejectForMinimumDuration(44_999L, 45_000L));
    }

    @Test
    public void fullLengthActualDurationMeetsMinimumAndIsAccepted() {
        assertFalse(NativeMusicPlayer.shouldRejectForMinimumDuration(45_000L, 45_000L));
        assertFalse(NativeMusicPlayer.shouldRejectForMinimumDuration(180_000L, 45_000L));
    }

    @Test
    public void unknownActualDurationPreservesProviderMetadataFallback() {
        assertFalse(NativeMusicPlayer.shouldRejectForMinimumDuration(0L, 45_000L));
        assertFalse(NativeMusicPlayer.shouldRejectForMinimumDuration(-1L, 45_000L));
    }

    @Test
    public void zeroMinimumDurationExemptsAuthorizedLocalAssets() {
        assertFalse(NativeMusicPlayer.shouldRejectForMinimumDuration(12_000L, 0L));
        assertFalse(NativeMusicPlayer.shouldRejectForMinimumDuration(12_000L, -100L));
    }
}
