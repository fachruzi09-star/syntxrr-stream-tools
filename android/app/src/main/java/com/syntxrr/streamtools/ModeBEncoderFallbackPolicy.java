package com.syntxrr.streamtools;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/**
 * Pure encoder configuration fallback policy for Mode B video preparation.
 * Builds an ordered candidate ladder preserving aspect/orientation while stepping down
 * FPS (60 -> 30) and resolution tiers (1440p -> 1080p -> 720p -> 540p) when a device
 * MediaCodec rejects the initial high profile.
 */
final class ModeBEncoderFallbackPolicy {
    static final int MIN_BITRATE_BPS = 500_000;
    static final int MAX_BITRATE_BPS = 20_000_000;
    private static final int[] STANDARD_SHORT_SIDES = new int[] { 1440, 1080, 720, 540 };

    private ModeBEncoderFallbackPolicy() { }

    interface VideoPreparer {
        boolean prepare(Candidate candidate);
    }

    static final class Candidate {
        final int width;
        final int height;
        final int fps;
        final int videoBitrate;
        final boolean fallback;
        final String reason;

        Candidate(int width, int height, int fps, int videoBitrate, boolean fallback, String reason) {
            this.width = ModeBStreamStatusSnapshot.normalizeDimension(width);
            this.height = ModeBStreamStatusSnapshot.normalizeDimension(height);
            this.fps = ModeBStreamStatusSnapshot.normalizeFps(fps);
            this.videoBitrate = clampBitrate(videoBitrate);
            this.fallback = fallback;
            this.reason = reason == null ? "" : reason.trim();
        }
    }

    static final class PreparationResult {
        final boolean prepared;
        final Candidate selected;
        final int attemptCount;

        PreparationResult(boolean prepared, Candidate selected, int attemptCount) {
            this.prepared = prepared;
            this.selected = selected;
            this.attemptCount = attemptCount;
        }
    }

    static List<Candidate> buildCandidates(
            int requestedWidth,
            int requestedHeight,
            int requestedFps,
            int requestedBitrate) {
        int normWidth = ModeBStreamStatusSnapshot.normalizeDimension(requestedWidth);
        int normHeight = ModeBStreamStatusSnapshot.normalizeDimension(requestedHeight);
        int normFps = ModeBStreamStatusSnapshot.normalizeFps(requestedFps);
        int normBitrate = clampBitrate(requestedBitrate);

        List<Candidate> result = new ArrayList<>();
        Set<String> seen = new LinkedHashSet<>();

        addIfUnique(result, seen, new Candidate(normWidth, normHeight, normFps, normBitrate, false, ""));

        int fallbackFps = Math.min(30, normFps);
        if (normFps > 30) {
            int scaledBitrate = scaleBitrate(normBitrate, 0.78);
            addIfUnique(result, seen, new Candidate(
                    normWidth,
                    normHeight,
                    30,
                    scaledBitrate,
                    true,
                    "Encoder fallback: frame rate diturunkan dari " + normFps + " fps ke 30 fps."
            ));
        }

        int currentShortSide = Math.min(normWidth, normHeight);
        long basePixels = (long) normWidth * normHeight;
        double aspectLongOverShort = Math.max(normWidth, normHeight) / (double) Math.max(1, currentShortSide);
        boolean isPortrait = normHeight > normWidth;
        boolean isSquare = normWidth == normHeight;

        for (int tierShortSide : STANDARD_SHORT_SIDES) {
            if (tierShortSide >= currentShortSide) continue;
            int tierWidth;
            int tierHeight;
            if (isSquare) {
                tierWidth = tierShortSide;
                tierHeight = tierShortSide;
            } else {
                int tierLongSide = evenDimension((int) Math.round(tierShortSide * aspectLongOverShort));
                if (isPortrait) {
                    tierWidth = tierShortSide;
                    tierHeight = tierLongSide;
                } else {
                    tierWidth = tierLongSide;
                    tierHeight = tierShortSide;
                }
            }
            tierWidth = ModeBStreamStatusSnapshot.normalizeDimension(tierWidth);
            tierHeight = ModeBStreamStatusSnapshot.normalizeDimension(tierHeight);

            double pixelRatio = basePixels > 0L
                    ? Math.min(1.0, ((double) tierWidth * tierHeight) / (double) basePixels)
                    : 0.5;
            double fpsFactor = normFps > 30 ? 0.85 : 1.0;
            int tierBitrate = scaleBitrate(normBitrate, Math.max(0.32, pixelRatio * fpsFactor));

            addIfUnique(result, seen, new Candidate(
                    tierWidth,
                    tierHeight,
                    fallbackFps,
                    tierBitrate,
                    true,
                    "Encoder fallback: output disesuaikan ke " + tierWidth + "x" + tierHeight
                            + " @ " + fallbackFps + " fps."
            ));
        }

        return Collections.unmodifiableList(result);
    }

    static PreparationResult prepareWithFallback(
            int requestedWidth,
            int requestedHeight,
            int requestedFps,
            int requestedBitrate,
            VideoPreparer preparer) {
        if (preparer == null) {
            throw new IllegalArgumentException("VideoPreparer tidak boleh null.");
        }
        List<Candidate> candidates = buildCandidates(requestedWidth, requestedHeight, requestedFps, requestedBitrate);
        int attempts = 0;
        Candidate lastAttempted = candidates.get(0);
        for (Candidate candidate : candidates) {
            attempts++;
            lastAttempted = candidate;
            try {
                if (preparer.prepare(candidate)) {
                    return new PreparationResult(true, candidate, attempts);
                }
            } catch (RuntimeException ignored) {
                // Hardware MediaCodec may throw on unsupported profile/level; advance to next safe tier.
            }
        }
        return new PreparationResult(false, lastAttempted, attempts);
    }

    private static void addIfUnique(List<Candidate> list, Set<String> seen, Candidate candidate) {
        String key = candidate.width + "x" + candidate.height + "@" + candidate.fps;
        if (seen.add(key)) {
            list.add(candidate);
        }
    }

    private static int clampBitrate(int bitrate) {
        return Math.max(MIN_BITRATE_BPS, Math.min(MAX_BITRATE_BPS, bitrate));
    }

    private static int scaleBitrate(int originalBitrate, double factor) {
        int scaled = (int) Math.round(originalBitrate * factor);
        int minPreferred = Math.min(originalBitrate, 900_000);
        return clampBitrate(Math.max(minPreferred, scaled));
    }

    private static int evenDimension(int raw) {
        int clamped = Math.max(ModeBStreamStatusSnapshot.MIN_DIMENSION,
                Math.min(ModeBStreamStatusSnapshot.MAX_DIMENSION, raw));
        return (clamped & 1) == 0 ? clamped : clamped - 1;
    }
}
