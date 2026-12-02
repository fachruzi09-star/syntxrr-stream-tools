package com.syntxrr.streamtools;

import org.json.JSONException;
import org.json.JSONObject;

/** Bounded canvas geometry for the dedicated MediaProjection layer in Mode B. */
final class ModeBScreenCaptureLayerSpec {
    final boolean enabled;
    final float x;
    final float y;
    final float width;
    final float height;
    final int rotation;
    final float opacity;
    final float layer;
    final String cropMode;
    final boolean grouped;

    ModeBScreenCaptureLayerSpec(boolean enabled, float x, float y, float width, float height,
                                int rotation, float opacity, float layer, String cropMode, boolean grouped) {
        this.enabled = enabled;
        this.x = clamp(x, 0f, 100f, 0f);
        this.y = clamp(y, 0f, 100f, 0f);
        this.width = clamp(width, 1f, 100f, 100f);
        this.height = clamp(height, 1f, 100f, 100f);
        this.rotation = normalizeRotation(rotation);
        if (!isSupportedQuarterTurn(this.rotation)) {
            throw new IllegalArgumentException("Rotasi Tangkapan Layar Mode B saat ini hanya mendukung 0°, 90°, 180°, atau 270°.");
        }
        this.opacity = clamp(opacity, 0f, 100f, 100f);
        this.layer = Float.isFinite(layer) ? layer : 0f;
        this.cropMode = "fit".equals(cropMode) ? cropMode : "fit";
        this.grouped = grouped;
    }

    static ModeBScreenCaptureLayerSpec fullFrame() {
        return new ModeBScreenCaptureLayerSpec(true, 0f, 0f, 100f, 100f, 0, 100f,
                Float.NEGATIVE_INFINITY, "fit", false);
    }

    static ModeBScreenCaptureLayerSpec disabled() {
        return new ModeBScreenCaptureLayerSpec(false, 0f, 0f, 100f, 100f, 0, 0f,
                Float.POSITIVE_INFINITY, "fit", false);
    }

    boolean hasSameConfiguration(ModeBScreenCaptureLayerSpec other) {
        if (other == null) return false;
        return enabled == other.enabled
                && Float.compare(x, other.x) == 0
                && Float.compare(y, other.y) == 0
                && Float.compare(width, other.width) == 0
                && Float.compare(height, other.height) == 0
                && rotation == other.rotation
                && Float.compare(opacity, other.opacity) == 0
                && Float.compare(layer, other.layer) == 0
                && cropMode.equals(other.cropMode)
                && grouped == other.grouped;
    }

    ModeBScreenCaptureLayerSpec requireActive() {
        if (!enabled || opacity <= 0f || opacity > 100f) {
            throw new IllegalArgumentException(
                    "Elemen Tangkapan Layar Mode B tidak aktif. Aktifkan Tangkapan Layar pada Studio sebelum LIVE Mode B.");
        }
        if (x < 0f || x >= 100f || y < 0f || y >= 100f || width <= 0f || width > 100f
                || height <= 0f || height > 100f) {
            throw new IllegalArgumentException(
                    "Batas geometri layer Tangkapan Layar Mode B berada di luar kanvas.");
        }
        if (!"fit".equals(cropMode) || !isSupportedQuarterTurn(rotation)) {
            throw new IllegalArgumentException("Crop atau rotasi layer Tangkapan Layar Mode B tidak didukung.");
        }
        return this;
    }

    static ModeBScreenCaptureLayerSpec requireActiveFromJson(String json) {
        if (json == null || json.trim().isEmpty()) return fullFrame();
        try {
            JSONObject object = new JSONObject(json);
            if (!object.optBoolean("enabled", true)) {
                throw new IllegalArgumentException(
                        "Elemen Tangkapan Layar Mode B tidak aktif. Aktifkan Tangkapan Layar pada Studio sebelum LIVE Mode B.");
            }
            String cropMode = object.optString("cropMode", "fit");
            if (!"fit".equals(cropMode)) {
                throw new IllegalArgumentException("Crop Mode Tangkapan Layar Mode B hanya mendukung Fit.");
            }
            double x = requireFiniteField(object, "x", 0d);
            double y = requireFiniteField(object, "y", 0d);
            double width = requireFiniteField(object, "width", 100d);
            double height = requireFiniteField(object, "height", 100d);
            double opacity = requireFiniteField(object, "opacity", 100d);
            double layer = object.has("layer") && !object.isNull("layer") ? object.optDouble("layer", 0d) : 0d;
            if (x < 0d || x >= 100d || y < 0d || y >= 100d) {
                throw new IllegalArgumentException("Posisi X/Y layer Tangkapan Layar Mode B tidak valid.");
            }
            if (width <= 0d || width > 100d || height <= 0d || height > 100d) {
                throw new IllegalArgumentException("Ukuran layer Tangkapan Layar Mode B harus berada di atas 0 hingga 100%.");
            }
            if (opacity <= 0d || opacity > 100d) {
                throw new IllegalArgumentException("Opasitas layer Tangkapan Layar Mode B harus lebih besar dari 0%.");
            }
            double rawRot = requireFiniteField(object, "rotation", 0d);
            int rotation = requireExactQuarterTurn(rawRot);
            return new ModeBScreenCaptureLayerSpec(
                    true,
                    (float) x,
                    (float) y,
                    (float) width,
                    (float) height,
                    rotation,
                    (float) opacity,
                    Double.isFinite(layer) ? (float) layer : 0f,
                    cropMode,
                    object.optBoolean("grouped", false)
            ).requireActive();
        } catch (JSONException exception) {
            throw new IllegalArgumentException("Konfigurasi layer Tangkapan Layar Mode B tidak valid.", exception);
        }
    }

    static ModeBScreenCaptureLayerSpec fromJson(String json) {
        if (json == null || json.trim().isEmpty()) return fullFrame();
        try {
            JSONObject object = new JSONObject(json);
            boolean enabled = object.optBoolean("enabled", true);
            String cropMode = object.optString("cropMode", "fit");
            if (!"fit".equals(cropMode)) {
                throw new IllegalArgumentException("Crop Mode Tangkapan Layar Mode B hanya mendukung Fit.");
            }
            int rotation = requireExactQuarterTurn(requireFiniteField(object, "rotation", 0d));
            return new ModeBScreenCaptureLayerSpec(
                    enabled,
                    finite(object.optDouble("x", 0d), 0f),
                    finite(object.optDouble("y", 0d), 0f),
                    finite(object.optDouble("width", 100d), 100f),
                    finite(object.optDouble("height", 100d), 100f),
                    rotation,
                    finite(object.optDouble("opacity", 100d), 100f),
                    finite(object.optDouble("layer", 0d), 0f),
                    cropMode,
                    object.optBoolean("grouped", false)
            );
        } catch (JSONException exception) {
            throw new IllegalArgumentException("Konfigurasi layer Tangkapan Layar Mode B tidak valid.", exception);
        }
    }

    private static double requireFiniteField(JSONObject object, String key, double fallback) throws JSONException {
        if (!object.has(key) || object.isNull(key)) return fallback;
        Object raw = object.get(key);
        if (!(raw instanceof Number)) {
            throw new IllegalArgumentException("Nilai numerik layer Tangkapan Layar Mode B tidak valid (" + key + ").");
        }
        double value = ((Number) raw).doubleValue();
        if (!Double.isFinite(value)) {
            throw new IllegalArgumentException("Nilai numerik layer Tangkapan Layar Mode B tidak valid (" + key + ").");
        }
        return value;
    }

    static int requireExactQuarterTurn(double rawDegrees) {
        if (!Double.isFinite(rawDegrees)
                || rawDegrees != Math.rint(rawDegrees)
                || rawDegrees < Integer.MIN_VALUE
                || rawDegrees > Integer.MAX_VALUE) {
            throw new IllegalArgumentException("Rotasi Tangkapan Layar Mode B saat ini hanya mendukung 0°, 90°, 180°, atau 270°.");
        }
        int normalized = normalizeRotation((int) rawDegrees);
        if (!isSupportedQuarterTurn(normalized)) {
            throw new IllegalArgumentException("Rotasi Tangkapan Layar Mode B saat ini hanya mendukung 0°, 90°, 180°, atau 270°.");
        }
        return normalized;
    }

    static int normalizeRotation(int value) {
        return ((value % 360) + 360) % 360;
    }

    static boolean isSupportedQuarterTurn(int normalizedDegrees) {
        return normalizedDegrees == 0 || normalizedDegrees == 90
                || normalizedDegrees == 180 || normalizedDegrees == 270;
    }

    private static float finite(double value, float fallback) {
        return Double.isFinite(value) ? (float) value : fallback;
    }

    private static float clamp(float value, float min, float max, float fallback) {
        return Float.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
    }
}
