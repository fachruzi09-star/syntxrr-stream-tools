package com.syntxrr.streamtools;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.util.concurrent.atomic.AtomicBoolean;

import org.junit.Test;

public final class ModeBCaptureDiagnosticsTest {
    @Test
    public void tracksStagesIndependentlyAndExposesEglLimitationHonestly() {
        ModeBCaptureDiagnostics diagnostics = new ModeBCaptureDiagnostics();
        ModeBCaptureDiagnostics.Snapshot initial = diagnostics.snapshot();
        assertFalse(initial.permissionGranted);
        assertFalse(initial.virtualDisplayCreated);
        assertFalse(initial.surfaceFrameArrived);
        assertFalse(initial.glFrameCallbackSubmitted);
        assertFalse(initial.glOutputCompletedAckAvailable);
        assertFalse(initial.eglOutputAckAvailable);
        assertFalse(initial.mediaCodecOutputAckAvailable);
        assertFalse(initial.rtmpNetworkDeliveryAckAvailable);
        assertEquals("", initial.resizeFailure);
        assertEquals(0L, initial.capturedFrameCount);

        diagnostics.recordPermissionAndEngine(
                true, 1L, ModeBCaptureEnginePolicy.Engine.COMPATIBILITY_OBJECT_LAYER, true);
        diagnostics.recordVirtualDisplayCreated(1L, 720, 1280);

        ModeBCaptureDiagnostics.Snapshot beforeFrame = diagnostics.snapshot();
        assertTrue(beforeFrame.permissionGranted);
        assertEquals(1L, beforeFrame.projectionGeneration);
        assertEquals("COMPATIBILITY_OBJECT_LAYER", beforeFrame.captureEngine);
        assertTrue(beforeFrame.captureLayerEnabled);
        assertTrue(beforeFrame.virtualDisplayCreated);
        assertEquals(720, beforeFrame.capturedWidth);
        assertEquals(1280, beforeFrame.capturedHeight);
        assertEquals(0L, beforeFrame.capturedFrameCount);
        assertFalse(beforeFrame.surfaceFrameArrived);
        assertFalse(beforeFrame.glFrameCallbackSubmitted);
        assertFalse(beforeFrame.eglOutputAckAvailable);

        // Resize increments only when dimensions actually change; failed resize clears once recovered
        diagnostics.recordResizeFailure(1L, "resize_temporary_error");
        assertEquals("resize_temporary_error", diagnostics.snapshot().resizeFailure);

        diagnostics.recordCapturedResize(1L, 720, 1280, true);
        assertEquals(0, diagnostics.snapshot().resizedCount);
        assertEquals("", diagnostics.snapshot().resizeFailure);
        diagnostics.recordCapturedResize(1L, 1280, 576, true);
        assertEquals(1, diagnostics.snapshot().resizedCount);
        assertEquals(1280, diagnostics.snapshot().capturedWidth);
        assertEquals(576, diagnostics.snapshot().capturedHeight);

        // Timeout recorded then cleared cleanly when actual SurfaceTexture arrives
        diagnostics.recordFirstFrameTimeout(1L);
        assertTrue(diagnostics.snapshot().firstFrameTimedOut);

        // Compatibility mode records SurfaceTexture arrival without claiming GL callback submission
        diagnostics.recordSurfaceFrameArrived(1L, 1710000001000L, false);
        ModeBCaptureDiagnostics.Snapshot compatFrame = diagnostics.snapshot();
        assertTrue(compatFrame.surfaceFrameArrived);
        assertFalse(compatFrame.glFrameCallbackSubmitted);
        assertFalse(compatFrame.firstFrameTimedOut);

        // Direct callback submission marks glFrameCallbackSubmitted without fabricating downstream acks
        diagnostics.recordSurfaceFrameArrived(1L, 1710000001033L, true);
        ModeBCaptureDiagnostics.Snapshot active = diagnostics.snapshot();
        assertEquals(1710000001000L, active.firstFrameArrivedAtMs);
        assertEquals(1710000001033L, active.lastFrameArrivedAtMs);
        assertEquals(2L, active.capturedFrameCount);
        assertTrue(active.surfaceFrameArrived);
        assertTrue(active.glFrameCallbackSubmitted);
        assertFalse(active.firstFrameTimedOut);
        assertFalse(active.glOutputCompletedAckAvailable);
        assertFalse(active.eglOutputAckAvailable);
        assertFalse(active.mediaCodecOutputAckAvailable);
        assertFalse(active.rtmpNetworkDeliveryAckAvailable);
    }

    @Test
    public void ignoresStaleProjectionGenerationAndTracksStopReshareVisibility() {
        ModeBCaptureDiagnostics diagnostics = new ModeBCaptureDiagnostics();
        diagnostics.recordPermissionAndEngine(
                true, 2L, ModeBCaptureEnginePolicy.Engine.DIRECT_SCREEN_SOURCE, true);
        diagnostics.recordVirtualDisplayCreated(2L, 720, 1280);

        // Stale generation 1 events must be ignored
        diagnostics.recordCapturedResize(1L, 640, 360, true);
        diagnostics.recordResizeFailure(1L, "stale_resize_error");
        diagnostics.recordSurfaceFrameArrived(1L, 9999L, true);
        diagnostics.recordFirstFrameTimeout(1L);
        diagnostics.recordProjectionStopped(1L, "stale_stop");

        ModeBCaptureDiagnostics.Snapshot snap = diagnostics.snapshot();
        assertEquals(720, snap.capturedWidth);
        assertEquals(0L, snap.capturedFrameCount);
        assertFalse(snap.surfaceFrameArrived);
        assertFalse(snap.glFrameCallbackSubmitted);
        assertTrue(snap.virtualDisplayCreated);
        assertEquals("", snap.projectionStoppedReason);
        assertEquals("", snap.resizeFailure);

        diagnostics.recordCapturedContentVisible(2L, false);
        diagnostics.recordReshareState("waiting_reshare");
        diagnostics.recordProjectionStopped(2L, "callback_onStop");
        diagnostics.recordRendererFailure("egl_context_lost");

        ModeBCaptureDiagnostics.Snapshot stopped = diagnostics.snapshot();
        assertFalse(stopped.capturedContentVisible);
        assertFalse(stopped.virtualDisplayCreated);
        assertEquals("waiting_reshare", stopped.reshareState);
        assertEquals("callback_onStop", stopped.projectionStoppedReason);
        assertEquals("egl_context_lost", stopped.rendererFailure);

        diagnostics.reset();
        ModeBCaptureDiagnostics.Snapshot reset = diagnostics.snapshot();
        assertFalse(reset.permissionGranted);
        assertEquals(0L, reset.projectionGeneration);
        assertEquals("NONE", reset.captureEngine);
        assertTrue(reset.capturedContentVisible);
        assertEquals("", reset.projectionStoppedReason);
        assertEquals("", reset.resizeFailure);
    }

    @Test
    public void separatesFrameArrivalFromGlCallbackSubmissionWithoutDoubleCounting() {
        ModeBCaptureDiagnostics diagnostics = new ModeBCaptureDiagnostics();
        diagnostics.recordPermissionAndEngine(
                true, 7L, ModeBCaptureEnginePolicy.Engine.DIRECT_SCREEN_SOURCE, true);
        diagnostics.recordVirtualDisplayCreated(7L, 720, 1280);

        AtomicBoolean stopping = new AtomicBoolean(false);

        // 1. FrameForwarder throws -> arrival is still recorded once, glFrameCallbackSubmitted remains false
        assertThrows(RuntimeException.class, () -> ModeBScreenCaptureVideoSource.dispatchSurfaceFrame(
                null,
                7L,
                frame -> { throw new RuntimeException("gl_interface_closed"); },
                diagnostics,
                1710000001000L,
                stopping));
        ModeBCaptureDiagnostics.Snapshot afterThrow = diagnostics.snapshot();
        assertTrue(afterThrow.surfaceFrameArrived);
        assertEquals(1L, afterThrow.capturedFrameCount);
        assertEquals(1710000001000L, afterThrow.firstFrameArrivedAtMs);
        assertFalse(afterThrow.glFrameCallbackSubmitted);

        // 2. FrameForwarder returns false -> arrival increments once, glFrameCallbackSubmitted remains false
        assertTrue(ModeBScreenCaptureVideoSource.dispatchSurfaceFrame(
                null,
                7L,
                frame -> false,
                diagnostics,
                1710000001033L,
                stopping));
        ModeBCaptureDiagnostics.Snapshot afterDeclined = diagnostics.snapshot();
        assertTrue(afterDeclined.surfaceFrameArrived);
        assertEquals(2L, afterDeclined.capturedFrameCount);
        assertFalse(afterDeclined.glFrameCallbackSubmitted);

        // 3. FrameForwarder returns true -> capturedFrameCount increments once (not twice) and glFrameCallbackSubmitted becomes true
        assertTrue(ModeBScreenCaptureVideoSource.dispatchSurfaceFrame(
                null,
                7L,
                frame -> true,
                diagnostics,
                1710000001066L,
                stopping));
        ModeBCaptureDiagnostics.Snapshot afterSubmitted = diagnostics.snapshot();
        assertTrue(afterSubmitted.surfaceFrameArrived);
        assertEquals(3L, afterSubmitted.capturedFrameCount);
        assertEquals(1710000001066L, afterSubmitted.lastFrameArrivedAtMs);
        assertTrue(afterSubmitted.glFrameCallbackSubmitted);
        assertFalse(afterSubmitted.glOutputCompletedAckAvailable);
        assertFalse(afterSubmitted.eglOutputAckAvailable);
        assertFalse(afterSubmitted.mediaCodecOutputAckAvailable);
        assertFalse(afterSubmitted.rtmpNetworkDeliveryAckAvailable);

        // 4. Separate direct diagnostics calls never double-count and ignore stale generations
        diagnostics.recordGlFrameCallbackSubmitted(6L);
        diagnostics.recordSurfaceFrameArrived(7L, 1710000001100L);
        diagnostics.recordGlFrameCallbackSubmitted(7L);
        assertEquals(4L, diagnostics.snapshot().capturedFrameCount);
    }
}
