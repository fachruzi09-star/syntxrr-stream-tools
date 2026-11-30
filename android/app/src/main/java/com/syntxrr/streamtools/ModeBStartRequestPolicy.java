package com.syntxrr.streamtools;

/**
 * Pure decision table for an incoming Mode B {@code ACTION_START} request.
 *
 * <p>A duplicate start request (double tap on Go Live, or a retry that raced the first request
 * before the service began the session) must never publish an error over a session that is still
 * being prepared or already LIVE. The encoder keeps running in that case, so rewriting the status
 * would desynchronise the native snapshot, the Studio UI and the floating HUD: Studio would stop
 * forwarding overlay events to a healthy RTMP session. Only a request that arrives after a
 * completed teardown may reset the runtime, and only a genuinely unfinished teardown may be
 * reported as a blocking error.</p>
 */
final class ModeBStartRequestPolicy {

    enum Decision {
        /** No session is owned and nothing is pending: start normally. */
        PROCEED,
        /** A session is owned and still running: ignore the request and keep the current status. */
        IGNORE_DUPLICATE_ACTIVE_SESSION,
        /** A previous session has not finished cleaning up: report the real blocking reason. */
        REJECT_NOT_CLEANED
    }

    private ModeBStartRequestPolicy() { }

    static Decision decide(
            boolean sessionOwned,
            boolean stopRequested,
            boolean readinessAllowsNewSession,
            boolean cleanupComplete) {
        if (sessionOwned && !stopRequested) return Decision.IGNORE_DUPLICATE_ACTIVE_SESSION;
        if (!readinessAllowsNewSession) return Decision.REJECT_NOT_CLEANED;
        if (!stopRequested) return Decision.PROCEED;
        return cleanupComplete ? Decision.PROCEED : Decision.REJECT_NOT_CLEANED;
    }
}
