package com.syntxrr.streamtools;

/**
 * Pure-Java execution helper for Mode B Direct screen capture resize plans.
 * Kept free of Android framework dependencies so JVM unit tests can exercise
 * coordinator and diagnostics updates without initializing Android Services or Main Looper.
 */
final class ModeBDirectResizeExecutor {
    interface DirectResizeUpdater {
        ModeBScreenCaptureVideoSource.ResizeOutcome update(int width, int height, long expectedGeneration);
    }

    private ModeBDirectResizeExecutor() { }

    static ModeBScreenCaptureResizePolicy.Dimensions executeDirectResize(
            ModeBScreenCaptureResizePolicy.ResizePlan plan,
            DirectResizeUpdater directSource,
            ModeBScreenCaptureResizePolicy.ResizeCoordinator coordinator,
            ModeBCaptureDiagnostics diagnostics) {
        if (plan == null || plan.targetDimensions == null) {
            throw new IllegalArgumentException("Rencana resize Direct tidak tersedia.");
        }
        if (directSource == null) {
            throw new IllegalStateException("Sumber tangkapan layar Direct tidak tersedia.");
        }
        if (coordinator == null) {
            throw new IllegalArgumentException("Koordinator resize Direct tidak tersedia.");
        }
        if (diagnostics == null) {
            throw new IllegalArgumentException("Diagnostik capture Direct tidak tersedia.");
        }
        ModeBScreenCaptureResizePolicy.Dimensions targetDims = plan.targetDimensions;
        ModeBScreenCaptureVideoSource.ResizeOutcome outcome =
                directSource.update(targetDims.width, targetDims.height, plan.generation);
        if (outcome == null || outcome == ModeBScreenCaptureVideoSource.ResizeOutcome.REJECTED) {
            throw new IllegalStateException(
                    "Sumber tangkapan layar Direct menolak penyesuaian ukuran.");
        }
        boolean displayChanged = coordinator.markResizeApplied(
                plan.generation, plan.rawWidth, plan.rawHeight, targetDims);
        boolean countAsResize =
                outcome == ModeBScreenCaptureVideoSource.ResizeOutcome.APPLIED && displayChanged;
        diagnostics.recordCapturedResize(
                plan.generation, targetDims.width, targetDims.height, countAsResize);
        return targetDims;
    }
}
