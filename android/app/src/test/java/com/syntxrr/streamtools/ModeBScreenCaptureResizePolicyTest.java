package com.syntxrr.streamtools;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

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
}
