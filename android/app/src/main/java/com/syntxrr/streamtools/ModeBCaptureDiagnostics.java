package com.syntxrr.streamtools;

/**
 * Thread-safe layered telemetry for Mode B MediaProjection capture stages.
 * Separates OS consent, VirtualDisplay creation, SurfaceTexture frame arrival,
 * GL input forwarding, and upstream EGL/RTMP limits without recording URLs,
 * stream keys, or captured image contents.
 */
final class ModeBCaptureDiagnostics {
    static final class Snapshot {
        final boolean permissionGranted;
        final long projectionGeneration;
        final String captureEngine;
        final boolean captureLayerEnabled;
        final boolean virtualDisplayCreated;
        final String virtualDisplayFailedReason;
        final int capturedWidth;
        final int capturedHeight;
        final int resizedCount;
        final long firstFrameArrivedAtMs;
        final long lastFrameArrivedAtMs;
        final long capturedFrameCount;
        final boolean glForwardConfirmed;
        final boolean firstFrameTimedOut;
        final boolean capturedContentVisible;
        final String projectionStoppedReason;
        final String reshareState;
        final String rendererFailure;
        // RootEncoder 2.8.1 upstream dependency does not expose per-frame EGL swap acks.
        final boolean eglOutputAckAvailable = false;

        Snapshot(boolean permissionGranted,
                 long projectionGeneration,
                 String captureEngine,
                 boolean captureLayerEnabled,
                 boolean virtualDisplayCreated,
                 String virtualDisplayFailedReason,
                 int capturedWidth,
                 int capturedHeight,
                 int resizedCount,
                 long firstFrameArrivedAtMs,
                 long lastFrameArrivedAtMs,
                 long capturedFrameCount,
                 boolean glForwardConfirmed,
                 boolean firstFrameTimedOut,
                 boolean capturedContentVisible,
                 String projectionStoppedReason,
                 String reshareState,
                 String rendererFailure) {
            this.permissionGranted = permissionGranted;
            this.projectionGeneration = projectionGeneration;
            this.captureEngine = captureEngine == null ? "NONE" : captureEngine;
            this.captureLayerEnabled = captureLayerEnabled;
            this.virtualDisplayCreated = virtualDisplayCreated;
            this.virtualDisplayFailedReason = safeText(virtualDisplayFailedReason);
            this.capturedWidth = Math.max(0, capturedWidth);
            this.capturedHeight = Math.max(0, capturedHeight);
            this.resizedCount = Math.max(0, resizedCount);
            this.firstFrameArrivedAtMs = Math.max(0L, firstFrameArrivedAtMs);
            this.lastFrameArrivedAtMs = Math.max(0L, lastFrameArrivedAtMs);
            this.capturedFrameCount = Math.max(0L, capturedFrameCount);
            this.glForwardConfirmed = glForwardConfirmed;
            this.firstFrameTimedOut = firstFrameTimedOut;
            this.capturedContentVisible = capturedContentVisible;
            this.projectionStoppedReason = safeText(projectionStoppedReason);
            this.reshareState = safeText(reshareState);
            this.rendererFailure = safeText(rendererFailure);
        }

        private static String safeText(String raw) {
            return raw == null ? "" : raw.trim();
        }
    }

    private final Object lock = new Object();
    private boolean permissionGranted;
    private long projectionGeneration;
    private String captureEngine = "NONE";
    private boolean captureLayerEnabled;
    private boolean virtualDisplayCreated;
    private String virtualDisplayFailedReason = "";
    private int capturedWidth;
    private int capturedHeight;
    private int resizedCount;
    private long firstFrameArrivedAtMs;
    private long lastFrameArrivedAtMs;
    private long capturedFrameCount;
    private boolean glForwardConfirmed;
    private boolean firstFrameTimedOut;
    private boolean capturedContentVisible = true;
    private String projectionStoppedReason = "";
    private String reshareState = "";
    private String rendererFailure = "";

    void reset() {
        synchronized (lock) {
            permissionGranted = false;
            projectionGeneration = 0L;
            captureEngine = "NONE";
            captureLayerEnabled = false;
            virtualDisplayCreated = false;
            virtualDisplayFailedReason = "";
            capturedWidth = 0;
            capturedHeight = 0;
            resizedCount = 0;
            firstFrameArrivedAtMs = 0L;
            lastFrameArrivedAtMs = 0L;
            capturedFrameCount = 0L;
            glForwardConfirmed = false;
            firstFrameTimedOut = false;
            capturedContentVisible = true;
            projectionStoppedReason = "";
            reshareState = "";
            rendererFailure = "";
        }
    }

    void recordPermissionAndEngine(boolean granted,
                                   long generation,
                                   ModeBCaptureEnginePolicy.Engine engine,
                                   boolean layerEnabled) {
        synchronized (lock) {
            permissionGranted = granted;
            projectionGeneration = Math.max(0L, generation);
            captureEngine = engine == null ? "NONE" : engine.name();
            captureLayerEnabled = layerEnabled;
            virtualDisplayCreated = false;
            virtualDisplayFailedReason = "";
            firstFrameTimedOut = false;
            glForwardConfirmed = false;
            capturedContentVisible = true;
            projectionStoppedReason = "";
        }
    }

    void recordVirtualDisplayCreated(long generation, int width, int height) {
        synchronized (lock) {
            if (generation != projectionGeneration) return;
            virtualDisplayCreated = true;
            virtualDisplayFailedReason = "";
            if (width > 0 && height > 0) {
                capturedWidth = width;
                capturedHeight = height;
            }
        }
    }

    void recordVirtualDisplayFailed(long generation, String reason) {
        synchronized (lock) {
            if (generation != projectionGeneration && projectionGeneration > 0L) return;
            virtualDisplayCreated = false;
            virtualDisplayFailedReason = reason == null ? "" : reason.trim();
        }
    }

    void recordCapturedResize(long generation, int width, int height, boolean countAsResize) {
        synchronized (lock) {
            if (generation != projectionGeneration || width <= 0 || height <= 0) return;
            boolean changed = width != capturedWidth || height != capturedHeight;
            capturedWidth = width;
            capturedHeight = height;
            if (countAsResize && changed) {
                resizedCount++;
            }
        }
    }

    void recordSurfaceFrameArrived(long generation, long timestampMs, boolean glForwarded) {
        synchronized (lock) {
            if (generation != projectionGeneration) return;
            long safeTs = Math.max(0L, timestampMs);
            if (firstFrameArrivedAtMs == 0L && safeTs > 0L) {
                firstFrameArrivedAtMs = safeTs;
            }
            if (safeTs > 0L) {
                lastFrameArrivedAtMs = safeTs;
            }
            capturedFrameCount++;
            if (glForwarded) {
                glForwardConfirmed = true;
            }
            firstFrameTimedOut = false;
        }
    }

    void recordFirstFrameTimeout(long generation) {
        synchronized (lock) {
            if (generation != projectionGeneration) return;
            firstFrameTimedOut = true;
        }
    }

    void recordCapturedContentVisible(long generation, boolean visible) {
        synchronized (lock) {
            if (generation != projectionGeneration) return;
            capturedContentVisible = visible;
        }
    }

    void recordProjectionStopped(long generation, String reason) {
        synchronized (lock) {
            if (generation != projectionGeneration && projectionGeneration > 0L) return;
            virtualDisplayCreated = false;
            projectionStoppedReason = reason == null ? "" : reason.trim();
        }
    }

    void recordReshareState(String state) {
        synchronized (lock) {
            reshareState = state == null ? "" : state.trim();
        }
    }

    void recordRendererFailure(String failure) {
        synchronized (lock) {
            rendererFailure = failure == null ? "" : failure.trim();
        }
    }

    Snapshot snapshot() {
        synchronized (lock) {
            return new Snapshot(
                    permissionGranted,
                    projectionGeneration,
                    captureEngine,
                    captureLayerEnabled,
                    virtualDisplayCreated,
                    virtualDisplayFailedReason,
                    capturedWidth,
                    capturedHeight,
                    resizedCount,
                    firstFrameArrivedAtMs,
                    lastFrameArrivedAtMs,
                    capturedFrameCount,
                    glForwardConfirmed,
                    firstFrameTimedOut,
                    capturedContentVisible,
                    projectionStoppedReason,
                    reshareState,
                    rendererFailure
            );
        }
    }
}
