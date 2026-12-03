package com.syntxrr.streamtools;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.util.concurrent.atomic.AtomicBoolean;

import org.junit.Test;

public final class ModeBScreenCaptureResizePolicyTest {
    @Test
    public void keepsAspectRatioAndAlignsEvenWhenCapturingLandscapeGameInPortraitCanvas() {
        // Captured 1080x2400 -> game switches to 2400x1080 inside 720x1280 portrait encoder canvas
        ModeBScreenCaptureResizePolicy.Dimensions dims =
                ModeBScreenCaptureResizePolicy.resolveVirtualDisplaySize(2400, 1080, 720, 1280);
        assertEquals(0, dims.width % 2);
        assertEquals(0, dims.height % 2);
        assertEquals(1280, dims.width);
        assertEquals(576, dims.height);
    }

    @Test
    public void keepsAspectRatioAndAlignsEvenWhenCapturingPortraitScreenInLandscapeCanvas() {
        ModeBScreenCaptureResizePolicy.Dimensions dims =
                ModeBScreenCaptureResizePolicy.resolveVirtualDisplaySize(1080, 2400, 1280, 720);
        assertEquals(0, dims.width % 2);
        assertEquals(0, dims.height % 2);
        assertEquals(576, dims.width);
        assertEquals(1280, dims.height);
    }

    @Test
    public void roundsOddDimensionsToEvenPositiveIntegers() {
        ModeBScreenCaptureResizePolicy.Dimensions dims =
                ModeBScreenCaptureResizePolicy.resolveVirtualDisplaySize(721, 541, 1280, 720);
        assertEquals(720, dims.width);
        assertEquals(540, dims.height);
        assertEquals(2, ModeBScreenCaptureResizePolicy.alignEvenDimension(1));
        assertEquals(2, ModeBScreenCaptureResizePolicy.alignEvenDimension(3));
        assertEquals(1280, ModeBScreenCaptureResizePolicy.alignEvenDimension(1281));
    }

    @Test
    public void resolvesDirectContentScaleLetterboxWhenLandscapeCapturedIntoPortraitCanvas() {
        ModeBScreenCaptureResizePolicy.DirectContentScale scale =
                ModeBScreenCaptureResizePolicy.resolveDirectContentScale(1280, 576, 720, 1280);
        assertEquals(1.0f, scale.scaleX, 0.001f);
        // canvasAspect (0.5625) / sourceAspect (2.2222...) = 0.253125
        assertEquals(0.253125f, scale.scaleY, 0.001f);
        assertTrue(scale.scaleY > 0.01f && scale.scaleY < 1.0f);
    }

    @Test
    public void resolvesDirectContentScalePillarboxWhenPortraitCapturedIntoLandscapeCanvas() {
        ModeBScreenCaptureResizePolicy.DirectContentScale scale =
                ModeBScreenCaptureResizePolicy.resolveDirectContentScale(576, 1280, 1280, 720);
        assertEquals(1.0f, scale.scaleY, 0.001f);
        // sourceAspect (0.45) / canvasAspect (1.7778) = 0.253125
        assertEquals(0.253125f, scale.scaleX, 0.001f);
    }

    @Test
    public void resolvesUnitScaleWhenAspectsMatch() {
        ModeBScreenCaptureResizePolicy.DirectContentScale scale =
                ModeBScreenCaptureResizePolicy.resolveDirectContentScale(1920, 1080, 1280, 720);
        assertEquals(1.0f, scale.scaleX, 0.001f);
        assertEquals(1.0f, scale.scaleY, 0.001f);
    }

    @Test
    public void rejectsInvalidDimensions() {
        assertThrows(IllegalArgumentException.class,
                () -> ModeBScreenCaptureResizePolicy.resolveVirtualDisplaySize(0, 720, 720, 1280));
        assertThrows(IllegalArgumentException.class,
                () -> ModeBScreenCaptureResizePolicy.resolveVirtualDisplaySize(720, 1280, 0, 1280));
        assertThrows(IllegalArgumentException.class,
                () -> ModeBScreenCaptureResizePolicy.resolveDirectContentScale(720, 0, 720, 1280));
    }

    @Test
    public void defersCompatibilityPreSurfaceResizeThenAppliesAfterVirtualDisplayCreation() {
        ModeBScreenCaptureResizePolicy.ResizeCoordinator coordinator =
                new ModeBScreenCaptureResizePolicy.ResizeCoordinator();
        coordinator.beginGeneration(1L, false, 1080, 2400, 576, 1280);

        ModeBScreenCaptureResizePolicy.PlanResult deferred =
                coordinator.prepareIncomingResize(1L, 2400, 1080, 720, 1280);
        assertEquals(ModeBScreenCaptureResizePolicy.PlanStatus.DEFERRED_PENDING, deferred.status);
        assertTrue(coordinator.hasPendingForGeneration(1L));
        assertEquals(1080, coordinator.getAppliedRawWidth());
        assertEquals(2400, coordinator.getAppliedRawHeight());

        ModeBScreenCaptureResizePolicy.ResizePlan pendingPlan =
                coordinator.markSurfaceCreatedAndTakePending(1L, 576, 1280, 720, 1280);
        assertNotNull(pendingPlan);
        assertEquals(1L, pendingPlan.generation);
        assertEquals(1280, pendingPlan.targetDimensions.width);
        assertEquals(576, pendingPlan.targetDimensions.height);

        assertTrue(coordinator.markResizeApplied(1L, 2400, 1080, pendingPlan.targetDimensions));
        assertFalse(coordinator.hasPendingForGeneration(1L));
        assertEquals(2400, coordinator.getAppliedRawWidth());
        assertEquals(1080, coordinator.getAppliedRawHeight());

        // Subsequent duplicate raw callback after apply is deduplicated cleanly
        ModeBScreenCaptureResizePolicy.PlanResult duplicate =
                coordinator.prepareIncomingResize(1L, 2400, 1080, 720, 1280);
        assertEquals(ModeBScreenCaptureResizePolicy.PlanStatus.STALE_OR_NO_OP, duplicate.status);
    }

    @Test
    public void preservesFailedResizeForBoundedRetryAndRecovery() {
        ModeBScreenCaptureResizePolicy.ResizeCoordinator coordinator =
                new ModeBScreenCaptureResizePolicy.ResizeCoordinator();
        coordinator.beginGeneration(2L, false, 1080, 2400, 576, 1280);
        assertNull(coordinator.markSurfaceCreatedAndTakePending(2L, 576, 1280, 720, 1280));

        ModeBScreenCaptureResizePolicy.PlanResult first =
                coordinator.prepareIncomingResize(2L, 2400, 1080, 720, 1280);
        assertEquals(ModeBScreenCaptureResizePolicy.PlanStatus.APPLY_NOW, first.status);

        // First resize failure does NOT mark new dimensions applied and schedules retry #1
        ModeBScreenCaptureResizePolicy.ResizeFailureResult fail1 =
                coordinator.markResizeFailed(2L, 2400, 1080);
        assertTrue(fail1.retryable);
        assertFalse(fail1.exhausted);
        assertEquals(1080, coordinator.getAppliedRawWidth());
        assertEquals(576, coordinator.getAppliedDisplayWidth());

        // Identical raw dimensions arriving again are NOT suppressed as already applied
        ModeBScreenCaptureResizePolicy.PlanResult sameAfterFail =
                coordinator.prepareIncomingResize(2L, 2400, 1080, 720, 1280);
        assertEquals(ModeBScreenCaptureResizePolicy.PlanStatus.APPLY_NOW, sameAfterFail.status);

        // Retry succeeds -> clears pending & failure state
        ModeBScreenCaptureResizePolicy.ResizePlan retryPlan =
                coordinator.takeScheduledRetry(2L, 720, 1280);
        assertNotNull(retryPlan);
        assertTrue(coordinator.markResizeApplied(2L, 2400, 1080, retryPlan.targetDimensions));
        assertFalse(coordinator.hasPendingForGeneration(2L));
        assertFalse(coordinator.isRetryExhausted());
        assertEquals(2400, coordinator.getAppliedRawWidth());

        // Exhaustion after MAX_RETRY_ATTEMPTS stops retrying rather than looping infinitely
        ModeBScreenCaptureResizePolicy.PlanResult nextFailAttempt =
                coordinator.prepareIncomingResize(2L, 1920, 1080, 720, 1280);
        assertEquals(ModeBScreenCaptureResizePolicy.PlanStatus.APPLY_NOW, nextFailAttempt.status);
        assertTrue(coordinator.markResizeFailed(2L, 1920, 1080).retryable);
        assertTrue(coordinator.markResizeFailed(2L, 1920, 1080).retryable);
        ModeBScreenCaptureResizePolicy.ResizeFailureResult exhausted =
                coordinator.markResizeFailed(2L, 1920, 1080);
        assertFalse(exhausted.retryable);
        assertTrue(exhausted.exhausted);
        assertNull(coordinator.takeScheduledRetry(2L, 720, 1280));
    }

    @Test
    public void isolatesStaleGenerationsAndReshareTransitions() {
        ModeBScreenCaptureResizePolicy.ResizeCoordinator coordinator =
                new ModeBScreenCaptureResizePolicy.ResizeCoordinator();
        coordinator.beginGeneration(1L, false, 1080, 2400, 576, 1280);
        assertEquals(ModeBScreenCaptureResizePolicy.PlanStatus.DEFERRED_PENDING,
                coordinator.prepareIncomingResize(1L, 2400, 1080, 720, 1280).status);

        // Retiring generation 1 on projection stop clears generation 1 pending state
        coordinator.retireGeneration(1L);
        assertFalse(coordinator.hasPendingForGeneration(1L));

        // Begin generation 2 for reshare with Compatibility layer (surfaceReady starts false again)
        coordinator.beginGeneration(2L, false, 1080, 2400, 576, 1280);
        assertEquals(ModeBScreenCaptureResizePolicy.PlanStatus.STALE_OR_NO_OP,
                coordinator.prepareIncomingResize(1L, 1600, 900, 720, 1280).status);
        assertNull(coordinator.markSurfaceCreatedAndTakePending(1L, 576, 1280, 720, 1280));
        assertFalse(coordinator.markResizeApplied(1L, 1600, 900,
                new ModeBScreenCaptureResizePolicy.Dimensions(1280, 720)));

        // Generation 2 pre-surface resize applies once generation 2 VirtualDisplay is created
        assertEquals(ModeBScreenCaptureResizePolicy.PlanStatus.DEFERRED_PENDING,
                coordinator.prepareIncomingResize(2L, 2400, 1080, 720, 1280).status);
        ModeBScreenCaptureResizePolicy.ResizePlan gen2Plan =
                coordinator.markSurfaceCreatedAndTakePending(2L, 576, 1280, 720, 1280);
        assertNotNull(gen2Plan);
        assertEquals(2L, gen2Plan.generation);
        assertEquals(1280, gen2Plan.targetDimensions.width);
        assertEquals(576, gen2Plan.targetDimensions.height);
    }

    @Test
    public void directEngineAcceptsPreStartResizeImmediately() {
        ModeBScreenCaptureResizePolicy.ResizeCoordinator coordinator =
                new ModeBScreenCaptureResizePolicy.ResizeCoordinator();
        coordinator.beginGeneration(3L, true, 1080, 2400, 576, 1280);
        assertTrue(coordinator.isDirectEngine());
        assertTrue(coordinator.isSurfaceReady());

        ModeBScreenCaptureResizePolicy.PlanResult plan =
                coordinator.prepareIncomingResize(3L, 2400, 1080, 720, 1280);
        assertEquals(ModeBScreenCaptureResizePolicy.PlanStatus.APPLY_NOW, plan.status);
        assertNotNull(plan.plan);
        assertEquals(1280, plan.plan.targetDimensions.width);
        assertEquals(576, plan.plan.targetDimensions.height);
    }

    @Test
    public void directSourceRejectsStaleInactiveAndNullSourceWithoutFalseApplied() {
        // 1. Stale generation or stopped/detached Direct source returns REJECTED without calling executor
        int[] currentSize = new int[] { 576, 1280 };
        final int[] executorCalls = new int[] { 0 };
        ModeBScreenCaptureVideoSource.ResizeExecutor countingExecutor = (w, h) -> executorCalls[0]++;

        assertEquals(
                ModeBScreenCaptureVideoSource.ResizeOutcome.REJECTED,
                ModeBScreenCaptureVideoSource.evaluateAndApplyResize(
                        1280, 576, 1L, 2L, false, true, true, true, currentSize, countingExecutor));
        assertEquals(
                ModeBScreenCaptureVideoSource.ResizeOutcome.REJECTED,
                ModeBScreenCaptureVideoSource.evaluateAndApplyResize(
                        576, 1280, 2L, 2L, true, true, true, true, currentSize, countingExecutor));
        assertEquals(
                ModeBScreenCaptureVideoSource.ResizeOutcome.REJECTED,
                ModeBScreenCaptureVideoSource.evaluateAndApplyResize(
                        1280, 576, 2L, 2L, false, false, false, false, currentSize, countingExecutor));
        assertEquals(
                ModeBScreenCaptureVideoSource.ResizeOutcome.REJECTED,
                ModeBScreenCaptureVideoSource.evaluateAndApplyResize(
                        1280, 576, 2L, 2L, false, true, true, false, currentSize, countingExecutor));
        assertEquals(0, executorCalls[0]);
        assertEquals(576, currentSize[0]);
        assertEquals(1280, currentSize[1]);

        // 2. Service coordination rejects REJECTED and null Direct source without marking applied
        ModeBScreenCaptureResizePolicy.ResizeCoordinator coordinator =
                new ModeBScreenCaptureResizePolicy.ResizeCoordinator();
        ModeBCaptureDiagnostics diagnostics = new ModeBCaptureDiagnostics();
        coordinator.beginGeneration(4L, true, 1080, 2400, 576, 1280);
        diagnostics.recordPermissionAndEngine(
                true, 4L, ModeBCaptureEnginePolicy.Engine.DIRECT_SCREEN_SOURCE, true);
        diagnostics.recordVirtualDisplayCreated(4L, 576, 1280);

        ModeBScreenCaptureResizePolicy.PlanResult resizePlan =
                coordinator.prepareIncomingResize(4L, 2400, 1080, 720, 1280);
        assertEquals(ModeBScreenCaptureResizePolicy.PlanStatus.APPLY_NOW, resizePlan.status);

        assertThrows(IllegalArgumentException.class, () -> ModeBDirectResizeExecutor.executeDirectResize(
                null,
                (w, h, gen) -> ModeBScreenCaptureVideoSource.ResizeOutcome.APPLIED,
                coordinator,
                diagnostics));
        assertThrows(IllegalStateException.class, () -> ModeBDirectResizeExecutor.executeDirectResize(
                resizePlan.plan,
                null,
                coordinator,
                diagnostics));
        assertThrows(IllegalStateException.class, () -> ModeBDirectResizeExecutor.executeDirectResize(
                resizePlan.plan,
                (w, h, gen) -> null,
                coordinator,
                diagnostics));
        assertThrows(IllegalStateException.class, () -> ModeBDirectResizeExecutor.executeDirectResize(
                resizePlan.plan,
                (w, h, gen) -> ModeBScreenCaptureVideoSource.ResizeOutcome.REJECTED,
                coordinator,
                diagnostics));

        assertEquals(1080, coordinator.getAppliedRawWidth());
        assertEquals(576, coordinator.getAppliedDisplayWidth());
        assertEquals(0, diagnostics.snapshot().resizedCount);
        assertEquals(576, diagnostics.snapshot().capturedWidth);

        // Integrates cleanly with the single bounded retry policy
        assertTrue(coordinator.markResizeFailed(4L, 2400, 1080).retryable);
        assertTrue(coordinator.hasPendingForGeneration(4L));
    }

    @Test
    public void directSourceRecognizesMatchingDimensionsAsValidNoOpAndAppliesChangedDimensions() {
        int[] currentSize = new int[] { 576, 1280 };
        final int[] executorCalls = new int[] { 0 };
        ModeBScreenCaptureVideoSource.ResizeOutcome matching =
                ModeBScreenCaptureVideoSource.evaluateAndApplyResize(
                        576, 1280, 5L, 5L, false, true, true, true, currentSize, (w, h) -> executorCalls[0]++);
        assertEquals(ModeBScreenCaptureVideoSource.ResizeOutcome.ALREADY_MATCHED, matching);
        assertEquals(0, executorCalls[0]);

        ModeBScreenCaptureVideoSource.ResizeOutcome applied =
                ModeBScreenCaptureVideoSource.evaluateAndApplyResize(
                        1280, 576, 5L, 5L, false, true, true, true, currentSize, (w, h) -> executorCalls[0]++);
        assertEquals(ModeBScreenCaptureVideoSource.ResizeOutcome.APPLIED, applied);
        assertEquals(1, executorCalls[0]);
        assertEquals(1280, currentSize[0]);
        assertEquals(576, currentSize[1]);

        ModeBScreenCaptureResizePolicy.ResizeCoordinator coordinator =
                new ModeBScreenCaptureResizePolicy.ResizeCoordinator();
        ModeBCaptureDiagnostics diagnostics = new ModeBCaptureDiagnostics();
        coordinator.beginGeneration(5L, true, 1080, 2400, 576, 1280);
        diagnostics.recordPermissionAndEngine(
                true, 5L, ModeBCaptureEnginePolicy.Engine.DIRECT_SCREEN_SOURCE, true);
        diagnostics.recordVirtualDisplayCreated(5L, 576, 1280);
        diagnostics.recordResizeFailure(5L, "transient_failure");

        // ALREADY_MATCHED updates raw tracking & clears resizeFailure without incrementing resizedCount
        ModeBScreenCaptureResizePolicy.PlanResult matchingRawPlan =
                coordinator.prepareIncomingResize(5L, 720, 1600, 720, 1280);
        assertEquals(ModeBScreenCaptureResizePolicy.PlanStatus.APPLY_NOW, matchingRawPlan.status);
        ModeBDirectResizeExecutor.executeDirectResize(
                matchingRawPlan.plan,
                (w, h, gen) -> ModeBScreenCaptureVideoSource.ResizeOutcome.ALREADY_MATCHED,
                coordinator,
                diagnostics);
        assertEquals(720, coordinator.getAppliedRawWidth());
        assertEquals(0, diagnostics.snapshot().resizedCount);
        assertEquals("", diagnostics.snapshot().resizeFailure);

        // APPLIED updates display dims & increments resizedCount only when display dimensions actually changed
        ModeBScreenCaptureResizePolicy.PlanResult landscapePlan =
                coordinator.prepareIncomingResize(5L, 2400, 1080, 720, 1280);
        ModeBDirectResizeExecutor.executeDirectResize(
                landscapePlan.plan,
                (w, h, gen) -> ModeBScreenCaptureVideoSource.ResizeOutcome.APPLIED,
                coordinator,
                diagnostics);
        assertEquals(2400, coordinator.getAppliedRawWidth());
        assertEquals(1280, coordinator.getAppliedDisplayWidth());
        assertEquals(576, coordinator.getAppliedDisplayHeight());
        assertEquals(1, diagnostics.snapshot().resizedCount);
        assertEquals(1280, diagnostics.snapshot().capturedWidth);

        // APPLIED when display dimensions remain identical must NOT increment resizedCount
        ModeBScreenCaptureResizePolicy.PlanResult sameDisplayLandscapePlan =
                coordinator.prepareIncomingResize(5L, 1920, 864, 720, 1280);
        assertEquals(ModeBScreenCaptureResizePolicy.PlanStatus.APPLY_NOW, sameDisplayLandscapePlan.status);
        assertEquals(1280, sameDisplayLandscapePlan.plan.targetDimensions.width);
        assertEquals(576, sameDisplayLandscapePlan.plan.targetDimensions.height);
        ModeBDirectResizeExecutor.executeDirectResize(
                sameDisplayLandscapePlan.plan,
                (w, h, gen) -> ModeBScreenCaptureVideoSource.ResizeOutcome.APPLIED,
                coordinator,
                diagnostics);
        assertEquals(1920, coordinator.getAppliedRawWidth());
        assertEquals(1, diagnostics.snapshot().resizedCount);
    }

    @Test
    public void directFirstFrameReadinessBlocksDeclinedGlAndIsolatesProjectionGenerations() {
        ModeBCaptureDiagnostics diagnostics = new ModeBCaptureDiagnostics();
        diagnostics.recordPermissionAndEngine(
                true, 2L, ModeBCaptureEnginePolicy.Engine.DIRECT_SCREEN_SOURCE, true);
        diagnostics.recordVirtualDisplayCreated(2L, 720, 1280);

        AtomicBoolean stopping = new AtomicBoolean(false);
        AtomicBoolean firstFrameDelivered = new AtomicBoolean(false);

        // Frame arrived while GL forwarder returned false -> must NOT mark firstFrameDelivered
        boolean firstAttempt = ModeBScreenCaptureVideoSource.dispatchSurfaceFrame(
                null, 2L, frame -> false, diagnostics, 1710000002000L, stopping);
        assertFalse(firstAttempt);
        assertFalse(ModeBScreenCaptureVideoSource.tryClaimFirstFrameDelivery(
                firstAttempt, false, true, 2L, 2L, firstFrameDelivered));
        assertFalse(firstFrameDelivered.get());

        // Old generation (1L) cannot satisfy readiness for current generation (2L)
        assertFalse(ModeBScreenCaptureVideoSource.tryClaimFirstFrameDelivery(
                true, false, true, 1L, 2L, firstFrameDelivered));
        assertFalse(firstFrameDelivered.get());

        // Subsequent valid frame on current generation (2L) satisfies readiness cleanly
        boolean recoveredAttempt = ModeBScreenCaptureVideoSource.dispatchSurfaceFrame(
                null, 2L, frame -> true, diagnostics, 1710000002033L, stopping);
        assertTrue(recoveredAttempt);
        assertTrue(ModeBScreenCaptureVideoSource.tryClaimFirstFrameDelivery(
                recoveredAttempt, false, true, 2L, 2L, firstFrameDelivered));
        assertTrue(firstFrameDelivered.get());
        assertTrue(diagnostics.snapshot().glFrameCallbackSubmitted);
        assertEquals(2L, diagnostics.snapshot().capturedFrameCount);
    }
}


