package com.syntxrr.streamtools;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public final class ModeBCaptureDiagnosticsTest {
    @Test
    public void tracksStagesIndependentlyAndExposesEglLimitationHonestly() {
        ModeBCaptureDiagnostics diagnostics = new ModeBCaptureDiagnostics();
        ModeBCaptureDiagnostics.Snapshot initial = diagnostics.snapshot();
        assertFalse(initial.permissionGranted);
        assertFalse(initial.virtualDisplayCreated);
        assertFalse(initial.glForwardConfirmed);
        assertFalse(initial.eglOutputAckAvailable);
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
        assertFalse(beforeFrame.glForwardConfirmed);
        assertFalse(beforeFrame.eglOutputAckAvailable);

        // Resize increments only when dimensions actually change
        diagnostics.recordCapturedResize(1L, 720, 1280, true);
        assertEquals(0, diagnostics.snapshot().resizedCount);
        diagnostics.recordCapturedResize(1L, 1280, 576, true);
        assertEquals(1, diagnostics.snapshot().resizedCount);
        assertEquals(1280, diagnostics.snapshot().capturedWidth);
        assertEquals(576, diagnostics.snapshot().capturedHeight);

        // Timeout recorded then cleared cleanly when actual SurfaceTexture + GL forwarding arrives
        diagnostics.recordFirstFrameTimeout(1L);
        assertTrue(diagnostics.snapshot().firstFrameTimedOut);

        diagnostics.recordSurfaceFrameArrived(1L, 1710000001000L, true);
        diagnostics.recordSurfaceFrameArrived(1L, 1710000001033L, true);
        ModeBCaptureDiagnostics.Snapshot active = diagnostics.snapshot();
        assertEquals(1710000001000L, active.firstFrameArrivedAtMs);
        assertEquals(1710000001033L, active.lastFrameArrivedAtMs);
        assertEquals(2L, active.capturedFrameCount);
        assertTrue(active.glForwardConfirmed);
        assertFalse(active.firstFrameTimedOut);
        assertFalse(active.eglOutputAckAvailable);
    }

    @Test
    public void ignoresStaleProjectionGenerationAndTracksStopReshareVisibility() {
        ModeBCaptureDiagnostics diagnostics = new ModeBCaptureDiagnostics();
        diagnostics.recordPermissionAndEngine(
                true, 2L, ModeBCaptureEnginePolicy.Engine.DIRECT_SCREEN_SOURCE, true);
        diagnostics.recordVirtualDisplayCreated(2L, 720, 1280);

        // Stale generation 1 events must be ignored
        diagnostics.recordCapturedResize(1L, 640, 360, true);
        diagnostics.recordSurfaceFrameArrived(1L, 9999L, true);
        diagnostics.recordFirstFrameTimeout(1L);
        diagnostics.recordProjectionStopped(1L, "stale_stop");

        ModeBCaptureDiagnostics.Snapshot snap = diagnostics.snapshot();
        assertEquals(720, snap.capturedWidth);
        assertEquals(0L, snap.capturedFrameCount);
        assertTrue(snap.virtualDisplayCreated);
        assertEquals("", snap.projectionStoppedReason);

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
    }
}
