package com.syntxrr.streamtools;

import static org.junit.Assert.*;

import org.junit.Test;

public final class ModeBAudioDspPolicyTest {
    @Test
    public void preservesExactLinearResponseWithinNormalHeadroom() {
        assertEquals(0, ModeBAudioDspPolicy.limitPcm16Sample(0));
        assertEquals(1250, ModeBAudioDspPolicy.limitPcm16Sample(1250));
        assertEquals(-500, ModeBAudioDspPolicy.limitPcm16Sample(-500));
        assertEquals(ModeBAudioDspPolicy.SOFT_KNEE_THRESHOLD,
                ModeBAudioDspPolicy.limitPcm16Sample(ModeBAudioDspPolicy.SOFT_KNEE_THRESHOLD));
        assertEquals(-ModeBAudioDspPolicy.SOFT_KNEE_THRESHOLD,
                ModeBAudioDspPolicy.limitPcm16Sample(-ModeBAudioDspPolicy.SOFT_KNEE_THRESHOLD));
    }

    @Test
    public void appliesMonotonicSoftKneeCompressionBeforeHardLimit() {
        int previous = ModeBAudioDspPolicy.SOFT_KNEE_THRESHOLD;
        for (int sample = ModeBAudioDspPolicy.SOFT_KNEE_THRESHOLD + 500;
             sample < ModeBAudioDspPolicy.HARD_CLIP_INPUT;
             sample += 500) {
            int limited = ModeBAudioDspPolicy.limitPcm16Sample(sample);
            assertTrue("Must compress sample below linear overshoot", limited < sample);
            assertTrue("Soft knee must stay strictly below Short.MAX_VALUE until hard limit", limited < Short.MAX_VALUE);
            assertTrue("Response must remain monotonically increasing", limited >= previous);
            previous = limited;
        }

        assertEquals(Short.MAX_VALUE, ModeBAudioDspPolicy.limitPcm16Sample(40_000));
        assertEquals(Short.MAX_VALUE, ModeBAudioDspPolicy.limitPcm16Sample(48_000));
        assertEquals(Short.MIN_VALUE, ModeBAudioDspPolicy.limitPcm16Sample(-40_000));
        assertEquals(Short.MIN_VALUE, ModeBAudioDspPolicy.limitPcm16Sample(-48_000));
    }
}
