package com.syntxrr.streamtools;

import com.pedro.encoder.Frame;
import com.pedro.encoder.input.audio.GetMicrophoneData;

/**
 * Preserves complete PCM input when RootEncoder's AAC input buffer is smaller than an AudioRecord
 * read. Every forwarded frame fits KEY_MAX_INPUT_SIZE and retains a monotonic per-sample timestamp.
 */
final class ModeBAudioPcmFrameForwarder {
    private ModeBAudioPcmFrameForwarder() { }

    static void forward(Frame source, GetMicrophoneData sink, ModeBScreensaverAudioPcmQueue screensaverQueue,
            int sampleRate, boolean stereo) {
        forward(source, sink, screensaverQueue, sampleRate, stereo, false, 1.0f);
    }

    static void forward(Frame source, GetMicrophoneData sink, ModeBScreensaverAudioPcmQueue screensaverQueue,
            int sampleRate, boolean stereo, boolean micMuted, float micGainFactor) {
        if (source == null || sink == null || sampleRate <= 0) return;
        byte[] buffer = source.getBuffer();
        int sourceOffset = source.getOffset();
        int sourceSize = source.getSize();
        int bytesPerPcmFrame = stereo ? 4 : 2;
        if (buffer == null || sourceOffset < 0 || sourceSize <= 0 || sourceOffset > buffer.length
                || sourceSize > buffer.length - sourceOffset) return;

        int alignedSize = sourceSize - sourceSize % bytesPerPcmFrame;
        int maxFrameBytes = AudioFrameCapacity.MAX_BYTES - (AudioFrameCapacity.MAX_BYTES % bytesPerPcmFrame);
        if (alignedSize <= 0 || maxFrameBytes <= 0) return;

        for (int consumed = 0; consumed < alignedSize; ) {
            int chunkBytes = Math.min(maxFrameBytes, alignedSize - consumed);
            chunkBytes -= chunkBytes % bytesPerPcmFrame;
            if (chunkBytes <= 0) return;

            long timestampUs = source.getTimeStamp() + (long) (consumed / bytesPerPcmFrame)
                    * 1_000_000L / sampleRate;
            Frame frame = consumed == 0 && chunkBytes == alignedSize && sourceSize == alignedSize
                    ? source : new Frame(buffer, sourceOffset + consumed, chunkBytes, timestampUs);

            applyMuteAndGainInPlace(
                    frame.getBuffer(), frame.getOffset(), frame.getSize(), micMuted, micGainFactor);

            if (screensaverQueue != null && stereo
                    && sampleRate == ModeBScreensaverAudioPcmQueue.SAMPLE_RATE) {
                screensaverQueue.mixInto(frame);
            }
            sink.inputPCMData(frame);
            consumed += chunkBytes;
        }
    }

    static void applyMuteAndGainInPlace(
            byte[] buffer, int offset, int sizeBytes, boolean muted, float gainFactor) {
        if (buffer == null || offset < 0 || sizeBytes <= 0 || offset > buffer.length
                || sizeBytes > buffer.length - offset) {
            return;
        }
        int alignedBytes = sizeBytes - (sizeBytes & 1);
        if (alignedBytes <= 0) return;
        if (muted) {
            java.util.Arrays.fill(buffer, offset, offset + alignedBytes, (byte) 0);
            return;
        }
        float clampedGain = Math.max(0.0f, Math.min(2.0f, gainFactor));
        if (Math.abs(clampedGain - 1.0f) < 0.005f) {
            return;
        }
        int end = offset + alignedBytes;
        for (int i = offset; i < end; i += 2) {
            int sample = (buffer[i] & 0xff) | (buffer[i + 1] << 8);
            int scaled = Math.round(sample * clampedGain);
            if (scaled > Short.MAX_VALUE) scaled = Short.MAX_VALUE;
            else if (scaled < Short.MIN_VALUE) scaled = Short.MIN_VALUE;
            buffer[i] = (byte) (scaled & 0xff);
            buffer[i + 1] = (byte) ((scaled >>> 8) & 0xff);
        }
    }

    private static final class AudioFrameCapacity {
        // Keep aligned with RootEncoder 2.8.1 AudioEncoder.inputSize / KEY_MAX_INPUT_SIZE.
        static final int MAX_BYTES = com.pedro.encoder.audio.AudioEncoder.inputSize;
    }
}
