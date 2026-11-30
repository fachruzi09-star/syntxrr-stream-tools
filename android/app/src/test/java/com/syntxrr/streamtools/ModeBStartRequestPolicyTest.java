package com.syntxrr.streamtools;

import org.junit.Test;
import static org.junit.Assert.*;

/**
 * Regression coverage for the duplicate start request rule: a second ACTION_START while the
 * encoder is still starting or LIVE must never be classified as a cleanup failure, because that
 * would publish an error over a healthy session and stop Studio overlay forwarding.
 */
public class ModeBStartRequestPolicyTest {

    @Test public void idleServiceStarts() {
        assertEquals(
                ModeBStartRequestPolicy.Decision.PROCEED,
                ModeBStartRequestPolicy.decide(false, false, true, true));
    }

    @Test public void duplicateStartWhileSessionOwnedIsIgnoredNotRejected() {
        // An active session reports canStartNewSession() == false; the owned-session rule wins so
        // the live status is preserved instead of being replaced with a cleanup error.
        assertEquals(
                ModeBStartRequestPolicy.Decision.IGNORE_DUPLICATE_ACTIVE_SESSION,
                ModeBStartRequestPolicy.decide(true, false, false, true));
    }

    @Test public void duplicateStartWhileLiveStaysIgnoredEvenWhenCleanupFlagsAreStale() {
        assertEquals(
                ModeBStartRequestPolicy.Decision.IGNORE_DUPLICATE_ACTIVE_SESSION,
                ModeBStartRequestPolicy.decide(true, false, false, false));
    }

    @Test public void pendingTeardownIsRejected() {
        assertEquals(
                ModeBStartRequestPolicy.Decision.REJECT_NOT_CLEANED,
                ModeBStartRequestPolicy.decide(false, true, true, false));
    }

    @Test public void readinessBlockWithoutOwnedSessionIsRejected() {
        assertEquals(
                ModeBStartRequestPolicy.Decision.REJECT_NOT_CLEANED,
                ModeBStartRequestPolicy.decide(false, false, false, true));
    }

    @Test public void completedTeardownStartsAgain() {
        assertEquals(
                ModeBStartRequestPolicy.Decision.PROCEED,
                ModeBStartRequestPolicy.decide(false, true, true, true));
    }
}
