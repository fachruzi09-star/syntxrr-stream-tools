package com.syntxrr.streamtools;

/**
 * Pure resize and aspect-fit calculations for Mode B MediaProjection VirtualDisplays.
 * Keeps encoder output fixed while matching the captured app/display aspect ratio and
 * enforcing even integer VirtualDisplay dimensions.
 */
final class ModeBScreenCaptureResizePolicy {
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
