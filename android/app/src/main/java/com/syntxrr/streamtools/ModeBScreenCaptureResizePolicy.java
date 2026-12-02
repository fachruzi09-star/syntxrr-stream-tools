package com.syntxrr.streamtools;

/**
 * Pure resize, aspect-fit, and pending/retry state coordination for Mode B
 * MediaProjection VirtualDisplays. Keeps encoder output fixed while matching the
 * captured app/display aspect ratio, enforcing even integer dimensions, retaining
 * pending Compatibility resizes until Surface creation, and never marking failed
 * resizes as applied.
 */
final class ModeBScreenCaptureResizePolicy {
    static final int MAX_RETRY_ATTEMPTS = 2;

    enum PlanStatus {
        STALE_OR_NO_OP,
        DEFERRED_PENDING,
        APPLY_NOW
    }

    static final class Dimensions {
        final int width;
        final int height;

        Dimensions(int width, int height) {
            this.width = width;
            this.height = height;
        }
    }

    static final class DirectContentScale {
        final float scaleX;
        final float scaleY;

        DirectContentScale(float scaleX, float scaleY) {
            this.scaleX = scaleX;
            this.scaleY = scaleY;
        }
    }

    static final class ResizePlan {
        final long generation;
        final int rawWidth;
        final int rawHeight;
        final Dimensions targetDimensions;

        ResizePlan(long generation, int rawWidth, int rawHeight, Dimensions targetDimensions) {
            this.generation = generation;
            this.rawWidth = rawWidth;
            this.rawHeight = rawHeight;
            this.targetDimensions = targetDimensions;
        }
    }

    static final class PlanResult {
        final PlanStatus status;
        final ResizePlan plan;

        private PlanResult(PlanStatus status, ResizePlan plan) {
            this.status = status;
            this.plan = plan;
        }

        static PlanResult staleOrNoOp() {
            return new PlanResult(PlanStatus.STALE_OR_NO_OP, null);
        }

        static PlanResult deferredPending() {
            return new PlanResult(PlanStatus.DEFERRED_PENDING, null);
        }

        static PlanResult applyNow(ResizePlan plan) {
            return new PlanResult(PlanStatus.APPLY_NOW, plan);
        }
    }

    static final class ResizeFailureResult {
        final boolean retryable;
        final int attemptCount;
        final boolean exhausted;

        ResizeFailureResult(boolean retryable, int attemptCount, boolean exhausted) {
            this.retryable = retryable;
            this.attemptCount = attemptCount;
            this.exhausted = exhausted;
        }
    }

    /**
     * Thread-safe coordinator tracking generation ownership, pending pre-surface resizes,
     * applied dimensions (committed only after success), and bounded failure retries.
     */
    static final class ResizeCoordinator {
        private final Object lock = new Object();
        private long activeGeneration;
        private boolean directEngine;
        private boolean surfaceReady;
        private int appliedRawWidth;
        private int appliedRawHeight;
        private int appliedDisplayWidth;
        private int appliedDisplayHeight;
        private boolean hasPending;
        private long pendingGeneration;
        private int pendingRawWidth;
        private int pendingRawHeight;
        private int pendingRetryCount;
        private boolean retryScheduled;
        private boolean retryExhausted;

        void reset() {
            synchronized (lock) {
                activeGeneration = 0L;
                directEngine = false;
                surfaceReady = false;
                appliedRawWidth = 0;
                appliedRawHeight = 0;
                appliedDisplayWidth = 0;
                appliedDisplayHeight = 0;
                clearPendingLocked();
            }
        }

        void beginGeneration(long generation,
                             boolean isDirectEngine,
                             int initialRawWidth,
                             int initialRawHeight,
                             int initialDisplayWidth,
                             int initialDisplayHeight) {
            if (generation <= 0L) {
                throw new IllegalArgumentException("Generasi MediaProjection tidak valid.");
            }
            synchronized (lock) {
                activeGeneration = generation;
                directEngine = isDirectEngine;
                surfaceReady = isDirectEngine;
                appliedRawWidth = Math.max(0, initialRawWidth);
                appliedRawHeight = Math.max(0, initialRawHeight);
                appliedDisplayWidth = initialDisplayWidth > 0 ? alignEvenDimension(initialDisplayWidth) : 0;
                appliedDisplayHeight = initialDisplayHeight > 0 ? alignEvenDimension(initialDisplayHeight) : 0;
                clearPendingLocked();
            }
        }

        void retireGeneration(long generation) {
            synchronized (lock) {
                if (generation <= 0L || generation == activeGeneration) {
                    activeGeneration = -1L;
                    surfaceReady = false;
                    clearPendingLocked();
                } else if (generation == pendingGeneration) {
                    clearPendingLocked();
                }
            }
        }

        PlanResult prepareIncomingResize(long generation,
                                         int rawWidth,
                                         int rawHeight,
                                         int maxCanvasWidth,
                                         int maxCanvasHeight) {
            if (rawWidth <= 0 || rawHeight <= 0 || maxCanvasWidth <= 0 || maxCanvasHeight <= 0) {
                return PlanResult.staleOrNoOp();
            }
            synchronized (lock) {
                if (generation <= 0L || generation != activeGeneration) {
                    return PlanResult.staleOrNoOp();
                }
                if (!hasPending && rawWidth == appliedRawWidth && rawHeight == appliedRawHeight) {
                    return PlanResult.staleOrNoOp();
                }
                Dimensions target = resolveVirtualDisplaySize(
                        rawWidth, rawHeight, maxCanvasWidth, maxCanvasHeight);
                boolean newDims = !hasPending
                        || pendingGeneration != generation
                        || pendingRawWidth != rawWidth
                        || pendingRawHeight != rawHeight;
                hasPending = true;
                pendingGeneration = generation;
                pendingRawWidth = rawWidth;
                pendingRawHeight = rawHeight;
                if (newDims) {
                    pendingRetryCount = 0;
                    retryScheduled = false;
                    retryExhausted = false;
                }
                if (!surfaceReady) {
                    return PlanResult.deferredPending();
                }
                return PlanResult.applyNow(new ResizePlan(generation, rawWidth, rawHeight, target));
            }
        }

        ResizePlan markSurfaceCreatedAndTakePending(long generation,
                                                    int createdDisplayWidth,
                                                    int createdDisplayHeight,
                                                    int maxCanvasWidth,
                                                    int maxCanvasHeight) {
            if (createdDisplayWidth <= 0 || createdDisplayHeight <= 0
                    || maxCanvasWidth <= 0 || maxCanvasHeight <= 0) {
                return null;
            }
            synchronized (lock) {
                if (generation <= 0L || generation != activeGeneration) {
                    return null;
                }
                surfaceReady = true;
                appliedDisplayWidth = alignEvenDimension(createdDisplayWidth);
                appliedDisplayHeight = alignEvenDimension(createdDisplayHeight);
                if (!hasPending || pendingGeneration != generation) {
                    return null;
                }
                Dimensions target = resolveVirtualDisplaySize(
                        pendingRawWidth, pendingRawHeight, maxCanvasWidth, maxCanvasHeight);
                if (target.width == appliedDisplayWidth && target.height == appliedDisplayHeight) {
                    appliedRawWidth = pendingRawWidth;
                    appliedRawHeight = pendingRawHeight;
                    clearPendingLocked();
                    return null;
                }
                return new ResizePlan(generation, pendingRawWidth, pendingRawHeight, target);
            }
        }

        boolean markResizeApplied(long generation, int rawWidth, int rawHeight, Dimensions appliedDims) {
            if (appliedDims == null || appliedDims.width <= 0 || appliedDims.height <= 0) {
                return false;
            }
            synchronized (lock) {
                if (generation <= 0L || generation != activeGeneration) {
                    return false;
                }
                int alignedW = alignEvenDimension(appliedDims.width);
                int alignedH = alignEvenDimension(appliedDims.height);
                boolean displayChanged = alignedW != appliedDisplayWidth || alignedH != appliedDisplayHeight;
                appliedRawWidth = rawWidth;
                appliedRawHeight = rawHeight;
                appliedDisplayWidth = alignedW;
                appliedDisplayHeight = alignedH;
                if (hasPending
                        && pendingGeneration == generation
                        && pendingRawWidth == rawWidth
                        && pendingRawHeight == rawHeight) {
                    clearPendingLocked();
                }
                return displayChanged;
            }
        }

        ResizeFailureResult markResizeFailed(long generation, int rawWidth, int rawHeight) {
            synchronized (lock) {
                if (generation <= 0L || generation != activeGeneration) {
                    return new ResizeFailureResult(false, 0, true);
                }
                boolean samePending = hasPending
                        && pendingGeneration == generation
                        && pendingRawWidth == rawWidth
                        && pendingRawHeight == rawHeight;
                if (!samePending) {
                    hasPending = true;
                    pendingGeneration = generation;
                    pendingRawWidth = rawWidth;
                    pendingRawHeight = rawHeight;
                    pendingRetryCount = 0;
                    retryExhausted = false;
                }
                pendingRetryCount++;
                retryScheduled = false;
                if (pendingRetryCount <= MAX_RETRY_ATTEMPTS) {
                    retryScheduled = true;
                    retryExhausted = false;
                    return new ResizeFailureResult(true, pendingRetryCount, false);
                }
                retryExhausted = true;
                retryScheduled = false;
                return new ResizeFailureResult(false, pendingRetryCount, true);
            }
        }

        ResizePlan takeScheduledRetry(long generation, int maxCanvasWidth, int maxCanvasHeight) {
            if (maxCanvasWidth <= 0 || maxCanvasHeight <= 0) return null;
            synchronized (lock) {
                if (generation <= 0L
                        || generation != activeGeneration
                        || !surfaceReady
                        || !hasPending
                        || pendingGeneration != generation
                        || retryExhausted) {
                    return null;
                }
                retryScheduled = false;
                Dimensions target = resolveVirtualDisplaySize(
                        pendingRawWidth, pendingRawHeight, maxCanvasWidth, maxCanvasHeight);
                return new ResizePlan(generation, pendingRawWidth, pendingRawHeight, target);
            }
        }

        boolean matchesActiveDisplaySize(long generation, int targetWidth, int targetHeight) {
            synchronized (lock) {
                return generation > 0L
                        && generation == activeGeneration
                        && surfaceReady
                        && appliedDisplayWidth == alignEvenDimension(targetWidth)
                        && appliedDisplayHeight == alignEvenDimension(targetHeight);
            }
        }

        boolean hasPendingForGeneration(long generation) {
            synchronized (lock) {
                return hasPending && generation > 0L && pendingGeneration == generation
                        && activeGeneration == generation;
            }
        }

        int getAppliedRawWidth() {
            synchronized (lock) { return appliedRawWidth; }
        }

        int getAppliedRawHeight() {
            synchronized (lock) { return appliedRawHeight; }
        }

        int getAppliedDisplayWidth() {
            synchronized (lock) { return appliedDisplayWidth; }
        }

        int getAppliedDisplayHeight() {
            synchronized (lock) { return appliedDisplayHeight; }
        }

        boolean isSurfaceReady() {
            synchronized (lock) { return surfaceReady; }
        }

        boolean isDirectEngine() {
            synchronized (lock) { return directEngine; }
        }

        boolean isRetryExhausted() {
            synchronized (lock) { return retryExhausted; }
        }

        private void clearPendingLocked() {
            hasPending = false;
            pendingGeneration = 0L;
            pendingRawWidth = 0;
            pendingRawHeight = 0;
            pendingRetryCount = 0;
            retryScheduled = false;
            retryExhausted = false;
        }
    }

    private ModeBScreenCaptureResizePolicy() { }

    static Dimensions resolveVirtualDisplaySize(int capturedWidth, int capturedHeight,
                                                int maxCanvasWidth, int maxCanvasHeight) {
        if (capturedWidth <= 0 || capturedHeight <= 0) {
            throw new IllegalArgumentException("Ukuran konten tangkapan layar tidak valid.");
        }
        if (maxCanvasWidth <= 0 || maxCanvasHeight <= 0) {
            throw new IllegalArgumentException("Ukuran kanvas output Mode B tidak valid.");
        }
        int maxLongSide = Math.max(2, Math.max(maxCanvasWidth, maxCanvasHeight));
        int currentLongSide = Math.max(capturedWidth, capturedHeight);
        double scale = currentLongSide > maxLongSide
                ? (double) maxLongSide / (double) currentLongSide
                : 1.0d;
        int scaledWidth = alignEvenDimension((int) Math.round(capturedWidth * scale));
        int scaledHeight = alignEvenDimension((int) Math.round(capturedHeight * scale));
        return new Dimensions(scaledWidth, scaledHeight);
    }

    static DirectContentScale resolveDirectContentScale(int sourceWidth, int sourceHeight,
                                                        int canvasWidth, int canvasHeight) {
        if (sourceWidth <= 0 || sourceHeight <= 0 || canvasWidth <= 0 || canvasHeight <= 0) {
            throw new IllegalArgumentException("Dimensi source dan kanvas harus positif.");
        }
        float sourceAspect = (float) sourceWidth / (float) sourceHeight;
        float canvasAspect = (float) canvasWidth / (float) canvasHeight;
        if (Math.abs(sourceAspect - canvasAspect) <= 0.001f) {
            return new DirectContentScale(1.0f, 1.0f);
        }
        if (sourceAspect > canvasAspect) {
            float scaleY = Math.max(0.01f, Math.min(1.0f, canvasAspect / sourceAspect));
            return new DirectContentScale(1.0f, scaleY);
        }
        float scaleX = Math.max(0.01f, Math.min(1.0f, sourceAspect / canvasAspect));
        return new DirectContentScale(scaleX, 1.0f);
    }

    static int alignEvenDimension(int value) {
        int clamped = Math.max(2, value);
        return (clamped & 1) == 0 ? clamped : Math.max(2, clamped - 1);
    }
}
