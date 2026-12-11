package com.syntxrr.streamtools;

/**
 * Soft-knee PCM16 audio limiter to soften moderate overshoot distortion when microphone gain > 100%
 * or multiple PCM streams (mic + internal + screensaver) sum cleanly, while preserving 100% exact
 * linear response below the knee and deterministic Short.MAX_VALUE / Short.MIN_VALUE saturation
 * on large overshoots.
 */
final class ModeBAudioDspPolicy {
    static final int SOFT_KNEE_THRESHOLD = 28_672;
    static final int HARD_CLIP_INPUT = 39_000;

    private ModeBAudioDspPolicy() { }

    static int limitPcm16Sample(long rawSample) {
        if (rawSample >= -SOFT_KNEE_THRESHOLD && rawSample <= SOFT_KNEE_THRESHOLD) {
            return (int) rawSample;
        }
        if (rawSample >= HARD_CLIP_INPUT) {
            return Short.MAX_VALUE;
        }
        if (rawSample <= -HARD_CLIP_INPUT) {
            return Short.MIN_VALUE;
        }

        boolean negative = rawSample < 0L;
        long abs = negative ? -rawSample : rawSample;
        double span = (double) (HARD_CLIP_INPUT - SOFT_KNEE_THRESHOLD);
        double t = (abs - SOFT_KNEE_THRESHOLD) / span; // (0, 1)
        // Smooth concave knee: monotonic increasing on [0, 1] (derivative 1.5 - t > 0)
        double shaped = t * (1.5d - 0.5d * t);
        long maxOut = negative ? -(long) Short.MIN_VALUE : (long) Short.MAX_VALUE;
        long headroom = maxOut - SOFT_KNEE_THRESHOLD;
        long magnitude = SOFT_KNEE_THRESHOLD + Math.round(shaped * headroom);
        long signed = negative ? -magnitude : magnitude;
        if (signed > Short.MAX_VALUE) return Short.MAX_VALUE;
        if (signed < Short.MIN_VALUE) return Short.MIN_VALUE;
        return (int) signed;
    }
}
