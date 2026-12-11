package com.syntxrr.streamtools;

import static org.junit.Assert.*;

import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

public final class ModeBEncoderFallbackPolicyTest {
    @Test
    public void drops60FpsTo30FpsBeforeSteppingResolutionDown() {
        List<ModeBEncoderFallbackPolicy.Candidate> candidates =
                ModeBEncoderFallbackPolicy.buildCandidates(1080, 1920, 60, 6_000_000);

        assertTrue(candidates.size() >= 3);
        ModeBEncoderFallbackPolicy.Candidate primary = candidates.get(0);
        assertFalse(primary.fallback);
        assertEquals(1080, primary.width);
        assertEquals(1920, primary.height);
        assertEquals(60, primary.fps);

        ModeBEncoderFallbackPolicy.Candidate fpsStep = candidates.get(1);
        assertTrue(fpsStep.fallback);
        assertEquals(1080, fpsStep.width);
        assertEquals(1920, fpsStep.height);
        assertEquals(30, fpsStep.fps);

        ModeBEncoderFallbackPolicy.Candidate resStep = candidates.get(2);
        assertTrue(resStep.fallback);
        assertEquals(720, resStep.width);
        assertEquals(1280, resStep.height);
        assertEquals(30, resStep.fps);
    }

    @Test
    public void preservesLandscapeAndSquareAspectRatios() {
        List<ModeBEncoderFallbackPolicy.Candidate> landscape =
                ModeBEncoderFallbackPolicy.buildCandidates(1920, 1080, 30, 4_500_000);
        assertEquals(1920, landscape.get(0).width);
        assertEquals(1080, landscape.get(0).height);
        assertEquals(1280, landscape.get(1).width);
        assertEquals(720, landscape.get(1).height);

        List<ModeBEncoderFallbackPolicy.Candidate> square =
                ModeBEncoderFallbackPolicy.buildCandidates(1080, 1080, 30, 4_000_000);
        assertEquals(720, square.get(1).width);
        assertEquals(720, square.get(1).height);
    }

    @Test
    public void selectsFirstSuccessfulFallbackCandidateEvenWhenPrimaryThrows() {
        List<String> attempted = new ArrayList<>();
        ModeBEncoderFallbackPolicy.PreparationResult result =
                ModeBEncoderFallbackPolicy.prepareWithFallback(
                        1080,
                        1920,
                        60,
                        6_000_000,
                        candidate -> {
                            attempted.add(candidate.width + "x" + candidate.height + "@" + candidate.fps);
                            if (candidate.fps > 30) {
                                throw new IllegalArgumentException("60fps codec unsupported");
                            }
                            return candidate.width <= 720;
                        }
                );

        assertTrue(result.prepared);
        assertTrue(result.selected.fallback);
        assertEquals(720, result.selected.width);
        assertEquals(1280, result.selected.height);
        assertEquals(30, result.selected.fps);
        assertEquals(3, result.attemptCount);
        assertEquals("1080x1920@60", attempted.get(0));
        assertEquals("1080x1920@30", attempted.get(1));
        assertEquals("720x1280@30", attempted.get(2));
    }
}
