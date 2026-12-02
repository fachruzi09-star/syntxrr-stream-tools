package com.syntxrr.streamtools;

import android.content.Context;
import android.opengl.GLES20;
import android.opengl.Matrix;
import android.os.Build;

import androidx.annotation.RequiresApi;

import com.pedro.encoder.R;
import com.pedro.encoder.input.gl.render.filters.BaseFilterRender;
import com.pedro.encoder.utils.gl.GlUtil;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;

/**
 * Aspect-preserving letterbox/pillarbox GLES filter for the DIRECT_SCREEN_SOURCE path.
 * Keeps the encoder output resolution fixed while preventing landscape/portrait distortion
 * when Android delivers dynamic MediaProjection size or orientation changes.
 */
@RequiresApi(api = Build.VERSION_CODES.JELLY_BEAN_MR2)
final class ModeBDirectAspectFilterRender extends BaseFilterRender {
    private static final String ASPECT_FRAGMENT_SHADER =
            "precision mediump float;\n" +
            "uniform sampler2D uSampler;\n" +
            "uniform vec2 uContentScale;\n" +
            "varying vec2 vTextureCoord;\n" +
            "void main() {\n" +
            "  vec2 scale = clamp(uContentScale, vec2(0.01), vec2(1.0));\n" +
            "  vec2 mapped = (vTextureCoord - vec2(0.5)) / scale + vec2(0.5);\n" +
            "  if (mapped.x < 0.0 || mapped.x > 1.0 || mapped.y < 0.0 || mapped.y > 1.0) {\n" +
            "    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);\n" +
            "  } else {\n" +
            "    gl_FragColor = texture2D(uSampler, mapped);\n" +
            "  }\n" +
            "}\n";

    private static final float[] VERTICES = {
            -1f, -1f, 0f, 0f, 0f,
             1f, -1f, 0f, 1f, 0f,
            -1f,  1f, 0f, 0f, 1f,
             1f,  1f, 0f, 1f, 1f
    };

    private final FloatBuffer vertexBuffer;
    private volatile float contentScaleX = 1.0f;
    private volatile float contentScaleY = 1.0f;
    private int program = -1;
    private int aPositionHandle = -1;
    private int aTextureHandle = -1;
    private int uMvpMatrixHandle = -1;
    private int uStMatrixHandle = -1;
    private int uSamplerHandle = -1;
    private int uContentScaleHandle = -1;
    private boolean releaseCompleted;

    ModeBDirectAspectFilterRender() {
        vertexBuffer = ByteBuffer.allocateDirect(VERTICES.length * FLOAT_SIZE_BYTES)
                .order(ByteOrder.nativeOrder()).asFloatBuffer();
        vertexBuffer.put(VERTICES).position(0);
        Matrix.setIdentityM(MVPMatrix, 0);
        Matrix.setIdentityM(STMatrix, 0);
    }

    void setContentScale(float scaleX, float scaleY) {
        if (!Float.isFinite(scaleX) || !Float.isFinite(scaleY) || scaleX <= 0f || scaleY <= 0f) {
            throw new IllegalArgumentException("Skala aspek direct capture tidak valid.");
        }
        contentScaleX = Math.max(0.01f, Math.min(1.0f, scaleX));
        contentScaleY = Math.max(0.01f, Math.min(1.0f, scaleY));
    }

    @Override
    protected void initGlFilter(Context context) {
        String vertexShader = GlUtil.getStringFromRaw(context, R.raw.simple_vertex);
        program = GlUtil.createProgram(vertexShader, ASPECT_FRAGMENT_SHADER);
        aPositionHandle = GLES20.glGetAttribLocation(program, "aPosition");
        aTextureHandle = GLES20.glGetAttribLocation(program, "aTextureCoord");
        uMvpMatrixHandle = GLES20.glGetUniformLocation(program, "uMVPMatrix");
        uStMatrixHandle = GLES20.glGetUniformLocation(program, "uSTMatrix");
        uSamplerHandle = GLES20.glGetUniformLocation(program, "uSampler");
        uContentScaleHandle = GLES20.glGetUniformLocation(program, "uContentScale");
        try {
            ModeBGlShaderInterfaceGuard.requireResolvedLocations(
                    "SYNTXRR DirectAspectFilter ES 2.0",
                    new String[] { "aPosition", "aTextureCoord", "uMVPMatrix", "uSTMatrix",
                            "uSampler", "uContentScale" },
                    new int[] { aPositionHandle, aTextureHandle, uMvpMatrixHandle, uStMatrixHandle,
                            uSamplerHandle, uContentScaleHandle });
        } catch (RuntimeException | Error failure) {
            if (program >= 0) {
                try {
                    GLES20.glDeleteProgram(program);
                } catch (RuntimeException | Error cleanupFailure) {
                    if (cleanupFailure != failure) failure.addSuppressed(cleanupFailure);
                }
            }
            program = -1;
            throw failure;
        }
    }

    @Override
    public void initFBOLink() {
        ModeBGlErrorGuard.requireNoError("sebelum inisialisasi FBO DirectAspectFilter", GLES20::glGetError);
        super.initFBOLink();
        ModeBGlErrorGuard.requireNoError("sesudah inisialisasi FBO DirectAspectFilter", GLES20::glGetError);
    }

    @Override
    public void draw() {
        ModeBGlErrorGuard.requireNoError("sebelum draw DirectAspectFilter", GLES20::glGetError);
        Throwable drawFailure = null;
        try {
            super.draw();
        } catch (RuntimeException | Error failure) {
            drawFailure = failure;
        }
        Throwable glFailure = null;
        try {
            ModeBGlErrorGuard.requireNoError("sesudah draw DirectAspectFilter", GLES20::glGetError);
        } catch (RuntimeException | Error failure) {
            glFailure = failure;
        }
        if (drawFailure != null) {
            if (glFailure != null && glFailure != drawFailure) drawFailure.addSuppressed(glFailure);
            if (drawFailure instanceof RuntimeException) throw (RuntimeException) drawFailure;
            if (drawFailure instanceof Error) throw (Error) drawFailure;
            throw new IllegalStateException("Render DirectAspectFilter gagal.", drawFailure);
        }
        if (glFailure != null) {
            if (glFailure instanceof RuntimeException) throw (RuntimeException) glFailure;
            if (glFailure instanceof Error) throw (Error) glFailure;
            throw new IllegalStateException("Operasi GL DirectAspectFilter gagal.", glFailure);
        }
    }

    @Override
    protected void drawFilter() {
        GLES20.glUseProgram(program);
        vertexBuffer.position(SQUARE_VERTEX_DATA_POS_OFFSET);
        GLES20.glVertexAttribPointer(aPositionHandle, 3, GLES20.GL_FLOAT, false,
                SQUARE_VERTEX_DATA_STRIDE_BYTES, vertexBuffer);
        GLES20.glEnableVertexAttribArray(aPositionHandle);

        vertexBuffer.position(SQUARE_VERTEX_DATA_UV_OFFSET);
        GLES20.glVertexAttribPointer(aTextureHandle, 2, GLES20.GL_FLOAT, false,
                SQUARE_VERTEX_DATA_STRIDE_BYTES, vertexBuffer);
        GLES20.glEnableVertexAttribArray(aTextureHandle);

        GLES20.glUniformMatrix4fv(uMvpMatrixHandle, 1, false, MVPMatrix, 0);
        GLES20.glUniformMatrix4fv(uStMatrixHandle, 1, false, STMatrix, 0);
        GLES20.glUniform1i(uSamplerHandle, 0);
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0);
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, previousTexId);
        GLES20.glUniform2f(uContentScaleHandle, contentScaleX, contentScaleY);
    }

    @Override
    protected void disableResources() {
        GlUtil.disableResources(aTextureHandle, aPositionHandle);
    }

    @Override
    public void release() {
        if (releaseCompleted) return;
        if (program >= 0) {
            try {
                GLES20.glDeleteProgram(program);
            } finally {
                program = -1;
            }
        }
        releaseCompleted = true;
    }
}
