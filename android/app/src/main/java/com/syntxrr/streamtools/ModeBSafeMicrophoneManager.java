package com.syntxrr.streamtools;

import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.os.Handler;
import android.os.HandlerThread;

import com.pedro.encoder.Frame;
import com.pedro.encoder.audio.AudioEncoder;
import com.pedro.encoder.input.audio.GetMicrophoneData;
import com.pedro.encoder.input.audio.MicrophoneManager;

import java.util.Arrays;

/**
 * Safely owns Mode B microphone-only and Mix AudioRecord instances.
 *
 * RootEncoder 2.8.1 reuses one `created` flag for the microphone and playback-capture creation
 * calls. A successful microphone creation can therefore leave that flag true when playback
 * capture creation fails. Validate the actual AudioRecord instances instead of trusting the
 * aggregate return value alone. In Mix mode, this manager also reads mic and playback-capture
 * legs independently so microphone mute and gain scaling apply strictly to mic PCM before mixing
 * with internal playback audio.
 */
class ModeBSafeMicrophoneManager extends MicrophoneManager {
    private static final int PLAYBACK_RING_CAPACITY_BYTES = 64 * 1024;
    private static final int MIX_READ_CHUNK_CAP_BYTES = 4096;

    private final GetMicrophoneData forwardCallback;
    private final PlaybackPcmRingBuffer playbackRingBuffer =
            new PlaybackPcmRingBuffer(PLAYBACK_RING_CAPACITY_BYTES);

    private HandlerThread playbackReaderThread;
    private volatile boolean mixMode;
    private volatile boolean mixStereo = true;
    private volatile boolean mixMicMuted = false;
    private volatile float mixMicGainFactor = 1.0f;

    ModeBSafeMicrophoneManager(GetMicrophoneData callback) {
        super(callback);
        this.forwardCallback = callback;
    }

    void setMixMicConfig(boolean muted, int gainPercent) {
        this.mixMicMuted = muted;
        int clampedPercent = Math.max(0, Math.min(200, gainPercent));
        this.mixMicGainFactor = clampedPercent / 100.0f;
    }

    boolean isMixMicMuted() {
        return mixMicMuted;
    }

    int getMixMicGainPercent() {
        return Math.round(mixMicGainFactor * 100.0f);
    }

    @Override
    public boolean createMicrophone(int audioSource, int sampleRate, boolean isStereo,
            boolean echoCanceler, boolean noiseSuppressor) {
        mixMode = false;
        return super.createMicrophone(audioSource, sampleRate, isStereo, echoCanceler, noiseSuppressor);
    }

    @Override
    public synchronized void start() {
        if (!mixMode) {
            super.start();
            return;
        }
        startMixCapture();
    }

    private void startMixCapture() {
        final AudioRecord mic = audioRecord;
        final AudioRecord pb = audioRecordDevice;
        final GetMicrophoneData callback = forwardCallback;
        if (!isInitialized(mic) || !isInitialized(pb) || callback == null) {
            throw new IllegalStateException("Recorder mix belum siap untuk mulai merekam.");
        }

        playbackRingBuffer.clear();
        mic.startRecording();
        if (!isRecording(mic)) {
            throw new IllegalStateException("Mikrofon mix gagal masuk status RECORDING.");
        }
        pb.startRecording();
        if (!isRecording(pb)) {
            throw new IllegalStateException("Audio internal mix gagal masuk status RECORDING.");
        }

        final int bytesPerPcmFrame = mixStereo ? 4 : 2;
        final int chunkBytes = resolveMixReadChunkBytes(bytesPerPcmFrame, AudioEncoder.inputSize);
        running = true;

        HandlerThread pbThread = new HandlerThread("SYNTXRR-MixPlaybackReader");
        pbThread.start();
        playbackReaderThread = pbThread;
        new Handler(pbThread.getLooper()).post(() -> {
            byte[] pbReadBuf = new byte[chunkBytes];
            while (running) {
                int read = pb.read(pbReadBuf, 0, pbReadBuf.length);
                if (read <= 0) {
                    if (!running) break;
                    continue;
                }
                int alignedRead = read - (read % bytesPerPcmFrame);
                if (alignedRead > 0) {
                    playbackRingBuffer.write(pbReadBuf, 0, alignedRead);
                }
            }
        });

        HandlerThread micThread = new HandlerThread("SYNTXRR-MixMicReader");
        micThread.start();
        handlerThread = micThread;
        new Handler(micThread.getLooper()).post(() -> {
            byte[] micReadBuf = new byte[chunkBytes];
            byte[] pbScratchBuf = new byte[chunkBytes];
            while (running) {
                int read = mic.read(micReadBuf, 0, micReadBuf.length);
                if (read <= 0) {
                    if (!running) break;
                    continue;
                }
                int alignedRead = read - (read % bytesPerPcmFrame);
                if (alignedRead <= 0) continue;

                byte[] mixedOut = new byte[alignedRead];
                mixPreScaledMicAndInternalChunk(
                        micReadBuf,
                        0,
                        alignedRead,
                        bytesPerPcmFrame,
                        playbackRingBuffer,
                        pbScratchBuf,
                        mixedOut,
                        0,
                        mixMicMuted,
                        mixMicGainFactor);

                callback.inputPCMData(new Frame(mixedOut, 0, alignedRead, System.nanoTime() / 1000L));
            }
        });
    }

    static int resolveMixReadChunkBytes(int bytesPerPcmFrame, int encoderMaxBytes) {
        int safeFrameBytes = Math.max(2, bytesPerPcmFrame);
        int boundedEncoderMax = encoderMaxBytes > 0 ? encoderMaxBytes : MIX_READ_CHUNK_CAP_BYTES;
        int maxEncoderBytes = Math.max(safeFrameBytes, boundedEncoderMax - (boundedEncoderMax % safeFrameBytes));
        int chunkBytes = Math.min(MIX_READ_CHUNK_CAP_BYTES, maxEncoderBytes);
        chunkBytes -= chunkBytes % safeFrameBytes;
        return Math.max(safeFrameBytes, chunkBytes);
    }

    /**
     * Applies mic mute and gain strictly to {@code micBuf} BEFORE mixing with unscaled internal
     * playback audio from {@code playbackBuffer}, writing the mixed PCM16 result to {@code mixedOut}.
     */
    static void mixPreScaledMicAndInternalChunk(
            byte[] micBuf,
            int micOffset,
            int sizeBytes,
            int bytesPerPcmFrame,
            PlaybackPcmRingBuffer playbackBuffer,
            byte[] pbScratchBuf,
            byte[] mixedOut,
            int mixedOutOffset,
            boolean micMuted,
            float micGainFactor) {
        if (micBuf == null || mixedOut == null || sizeBytes <= 0) return;
        int safeFrameBytes = Math.max(2, bytesPerPcmFrame);
        int alignedBytes = sizeBytes - (sizeBytes % safeFrameBytes);
        if (alignedBytes <= 0) return;

        ModeBAudioPcmFrameForwarder.applyMuteAndGainInPlace(
                micBuf, micOffset, alignedBytes, micMuted, micGainFactor);

        int pbRead = 0;
        if (playbackBuffer != null && pbScratchBuf != null && pbScratchBuf.length >= alignedBytes) {
            pbRead = playbackBuffer.readUpTo(pbScratchBuf, alignedBytes);
            pbRead -= pbRead % safeFrameBytes;
            if (pbRead > 0 && pbRead < alignedBytes) {
                Arrays.fill(pbScratchBuf, pbRead, alignedBytes, (byte) 0);
            }
        }

        byte[] overlay = pbRead > 0 ? pbScratchBuf : null;
        ModeBScreensaverPcmMixer.mixInto(
                micBuf, micOffset, overlay, 0, mixedOut, mixedOutOffset, alignedBytes, 1.0f, 1.0f);
    }

    static final class PlaybackPcmRingBuffer {
        private final byte[] data;
        private int head;
        private int size;

        PlaybackPcmRingBuffer(int capacity) {
            if (capacity <= 0) throw new IllegalArgumentException("Capacity must be positive.");
            this.data = new byte[capacity];
        }

        synchronized void write(byte[] src, int offset, int length) {
            if (src == null || offset < 0 || length <= 0 || offset > src.length || length > src.length - offset) {
                return;
            }
            if (length >= data.length) {
                int tailOffset = offset + (length - data.length);
                System.arraycopy(src, tailOffset, data, 0, data.length);
                head = 0;
                size = data.length;
                return;
            }
            int overflow = (size + length) - data.length;
            if (overflow > 0) {
                head = (head + overflow) % data.length;
                size -= overflow;
            }
            int tail = (head + size) % data.length;
            int firstPart = Math.min(length, data.length - tail);
            System.arraycopy(src, offset, data, tail, firstPart);
            int remaining = length - firstPart;
            if (remaining > 0) {
                System.arraycopy(src, offset + firstPart, data, 0, remaining);
            }
            size += length;
        }

        synchronized int readUpTo(byte[] dst, int maxBytes) {
            if (dst == null || maxBytes <= 0 || size <= 0) return 0;
            int toRead = Math.min(size, Math.min(maxBytes, dst.length));
            int firstPart = Math.min(toRead, data.length - head);
            System.arraycopy(data, head, dst, 0, firstPart);
            int remaining = toRead - firstPart;
            if (remaining > 0) {
                System.arraycopy(data, 0, dst, firstPart, remaining);
            }
            head = (head + toRead) % data.length;
            size -= toRead;
            return toRead;
        }

        synchronized void clear() {
            head = 0;
            size = 0;
        }

        synchronized int availableBytes() {
            return size;
        }
    }

    /**
     * RootEncoder's stop() calls AudioRecord.stop() before release() for every non-null record.
     * A partially initialized or never-started playback recorder can throw at stop(), preventing
     * release() and making every later cleanup retry fail at the same point. Stop active recorders
     * to unblock blocking reads, join the reader(s), and then independently attempt each release.
     * Keep a field reference only when release itself fails so a later stop() can retry it.
     */
    @Override
    public synchronized void stop() {
        running = false;
        HandlerThread readerThread = handlerThread;
        HandlerThread pbThread = playbackReaderThread;
        AudioRecord microphoneRecord = audioRecord;
        AudioRecord playbackRecord = audioRecordDevice;

        // Reader loops perform blocking AudioRecord.read() calls. Wake both legs before joining
        // the threads; otherwise a silent/stalled capture leg can keep a reader inside read().
        ModeBAudioReaderRetirement.stopAndJoin(
                readerThread == null ? null : new ModeBAudioReaderRetirement.ReaderThread() {
                    @Override public void quitSafely() { readerThread.quitSafely(); }
                    @Override public boolean join(long timeoutMs) {
                        return ModeBThreadJoinPolicy.join(readerThread, timeoutMs);
                    }
                },
                cleanupRecorder(microphoneRecord),
                cleanupRecorder(playbackRecord),
                200L
        );

        if (pbThread != null) {
            pbThread.quitSafely();
            if (!ModeBThreadJoinPolicy.join(pbThread, 200L)) {
                throw new IllegalStateException(
                        "Thread pembaca audio internal belum berhenti; AudioRecord dipertahankan untuk cleanup aman.");
            }
            playbackReaderThread = null;
        }
        playbackRingBuffer.clear();

        Throwable cleanupFailure = null;
        if (microphoneRecord != null) {
            Throwable failure = releaseRecorder(microphoneRecord);
            if (failure == null) audioRecord = null;
            else cleanupFailure = append(cleanupFailure, failure);
        }

        if (playbackRecord != null) {
            Throwable failure = releaseRecorder(playbackRecord);
            if (failure == null) audioRecordDevice = null;
            else cleanupFailure = append(cleanupFailure, failure);
        }

        if (audioRecord != null || audioRecordDevice != null) {
            IllegalStateException failure = new IllegalStateException(
                    "Satu atau lebih AudioRecord belum berhasil dilepas; cleanup harus dicoba ulang.");
            if (cleanupFailure != null) failure.addSuppressed(cleanupFailure);
            throw failure;
        }

        mixMode = false;
        // Both recorder references are now null, so the RootEncoder base cleanup can safely
        // release its private post-process effects and reset its created flag.
        super.stop();
    }

    private static ModeBAudioRecordCleanup.Recorder cleanupRecorder(AudioRecord record) {
        if (record == null) return null;
        return new ModeBAudioRecordCleanup.Recorder() {
            @Override public int state() { return record.getState(); }
            @Override public int recordingState() { return record.getRecordingState(); }
            @Override public void clearPositionUpdateListener() { record.setRecordPositionUpdateListener(null); }
            @Override public void stop() { record.stop(); }
            @Override public void release() { record.release(); }
        };
    }

    private static Throwable releaseRecorder(AudioRecord record) {
        return ModeBAudioRecordCleanup.release(cleanupRecorder(record));
    }

    private static Throwable append(Throwable first, Throwable next) {
        if (first == null) return next;
        first.addSuppressed(next);
        return first;
    }

    @Override
    public boolean createMixMicrophone(int audioSource, AudioPlaybackCaptureConfiguration config,
            int sampleRate, boolean isStereo, boolean echoCanceler, boolean noiseSuppressor) {
        mixMode = false;
        mixStereo = isStereo;
        boolean reportedCreated = super.createMixMicrophone(audioSource, config, sampleRate,
                isStereo, echoCanceler, noiseSuppressor);

        boolean microphoneReady = isInitialized(audioRecord);
        boolean playbackCaptureReady = isInitialized(audioRecordDevice);

        // AudioRecord.stop() throws for an uninitialized recorder. Retire such partial objects
        // here so MicrophoneManager.stop() can safely release any initialized peer recorder.
        if (!microphoneReady) audioRecord = releaseUninitialized(audioRecord);
        if (!playbackCaptureReady) audioRecordDevice = releaseUninitialized(audioRecordDevice);

        boolean ready = reportedCreated && microphoneReady && playbackCaptureReady;
        mixMode = ready;
        return ready;
    }

    boolean isMicrophoneRecorderInitialized() {
        return isInitialized(audioRecord);
    }

    boolean isPlaybackCaptureRecorderInitialized() {
        return isInitialized(audioRecordDevice);
    }

    boolean isMicrophoneRecording() {
        return isRecording(audioRecord);
    }

    boolean isPlaybackCaptureRecording() {
        return isRecording(audioRecordDevice);
    }

    private static boolean isInitialized(AudioRecord record) {
        if (record == null) return false;
        try {
            return record.getState() == AudioRecord.STATE_INITIALIZED;
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    private static boolean isRecording(AudioRecord record) {
        if (!isInitialized(record)) return false;
        try {
            return record.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING;
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    boolean isPlaybackCaptureSilenced(android.content.Context context) {
        if (context == null || android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.Q) {
            return false;
        }
        AudioRecord pb = audioRecordDevice;
        if (!isInitialized(pb)) return false;
        try {
            android.media.AudioManager am =
                    (android.media.AudioManager) context.getApplicationContext().getSystemService(android.content.Context.AUDIO_SERVICE);
            if (am == null) return false;
            int targetSessionId = pb.getAudioSessionId();
            java.util.List<android.media.AudioRecordingConfiguration> configs = am.getActiveRecordingConfigurations();
            if (configs == null) return false;
            for (android.media.AudioRecordingConfiguration cfg : configs) {
                if (cfg != null && cfg.getClientAudioSessionId() == targetSessionId && cfg.isClientSilenced()) {
                    return true;
                }
            }
        } catch (RuntimeException ignored) {
            return false;
        }
        return false;
    }

    private static AudioRecord releaseUninitialized(AudioRecord record) {
        if (record == null) return null;
        try {
            record.release();
            return null;
        } catch (RuntimeException | Error releaseFailure) {
            // Keep the reference so the normal source cleanup can retry and fail closed.
            return record;
        }
    }
}
