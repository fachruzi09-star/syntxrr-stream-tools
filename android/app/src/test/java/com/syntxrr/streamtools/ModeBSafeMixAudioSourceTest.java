package com.syntxrr.streamtools;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import com.pedro.encoder.Frame;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

/**
 * Pure JVM regression tests for Mode B MIX pre-mix microphone mute/gain isolation.
 */
public final class ModeBSafeMixAudioSourceTest {
    private static byte[] pcmSamples(int... samples) {
        byte[] out = new byte[samples.length * 2];
        for (int i = 0; i < samples.length; i++) {
            short clamped = (short) Math.max(Short.MIN_VALUE, Math.min(Short.MAX_VALUE, samples[i]));
            out[i * 2] = (byte) (clamped & 0xff);
            out[i * 2 + 1] = (byte) ((clamped >>> 8) & 0xff);
        }
        return out;
    }

    private static int readSample(byte[] buf, int sampleIndex) {
        int i = sampleIndex * 2;
        int raw = (buf[i] & 0xff) | ((buf[i + 1] & 0xff) << 8);
        return raw >= 0x8000 ? raw - 0x10000 : raw;
    }

    @Test
    public void muteZeroesOnlyMicrophoneWhileInternalPlaybackRemainsAudibleAndUnscaled() {
        ModeBSafeMicrophoneManager.PlaybackPcmRingBuffer playbackBuffer =
                new ModeBSafeMicrophoneManager.PlaybackPcmRingBuffer(64);
        byte[] micPcm = pcmSamples(600, -400, 1200, -900);
        byte[] internalPcm = pcmSamples(350, 700, -250, 500);
        playbackBuffer.write(internalPcm, 0, internalPcm.length);

        byte[] scratch = new byte[micPcm.length];
        byte[] mixedOut = new byte[micPcm.length];

        ModeBSafeMicrophoneManager.mixPreScaledMicAndInternalChunk(
                micPcm, 0, micPcm.length, 4, playbackBuffer, scratch, mixedOut, 0, true, 1.5f);

        assertEquals(350, readSample(mixedOut, 0));
        assertEquals(700, readSample(mixedOut, 1));
        assertEquals(-250, readSample(mixedOut, 2));
        assertEquals(500, readSample(mixedOut, 3));
    }

    @Test
    public void micGainScalesOnlyMicrophonePcmBeforeMixingWithUnscaledInternalAudio() {
        ModeBSafeMicrophoneManager.PlaybackPcmRingBuffer playbackBuffer =
                new ModeBSafeMicrophoneManager.PlaybackPcmRingBuffer(64);

        // 200% mic gain doubles mic (100 -> 200) while leaving internal (1000) untouched (sum = 1200).
        byte[] micUp = pcmSamples(100, -150, 20_000, -20_000);
        byte[] internalUp = pcmSamples(1000, 500, 100, -100);
        playbackBuffer.write(internalUp, 0, internalUp.length);
        byte[] scratch = new byte[micUp.length];
        byte[] outUp = new byte[micUp.length];

        ModeBSafeMicrophoneManager.mixPreScaledMicAndInternalChunk(
                micUp, 0, micUp.length, 4, playbackBuffer, scratch, outUp, 0, false, 2.0f);

        assertEquals(1200, readSample(outUp, 0));
        assertEquals(200, readSample(outUp, 1));
        // Mic sample 20000 * 2.0 saturates cleanly at Short.MAX_VALUE (32767), then mixes +100 -> saturated 32767.
        assertEquals(Short.MAX_VALUE, readSample(outUp, 2));
        assertEquals(Short.MIN_VALUE, readSample(outUp, 3));

        // 50% mic gain halves mic (400 -> 200) while leaving internal (1000) untouched (sum = 1200).
        byte[] micDown = pcmSamples(400, -400);
        byte[] internalDown = pcmSamples(1000, 1000);
        playbackBuffer.write(internalDown, 0, internalDown.length);
        byte[] scratchDown = new byte[micDown.length];
        byte[] outDown = new byte[micDown.length];

        ModeBSafeMicrophoneManager.mixPreScaledMicAndInternalChunk(
                micDown, 0, micDown.length, 4, playbackBuffer, scratchDown, outDown, 0, false, 0.5f);

        assertEquals(1200, readSample(outDown, 0));
        assertEquals(800, readSample(outDown, 1));
    }

    @Test
    public void mixMicMuteAndGainDoNotAffectDownstreamScreensaverAudioQueue() {
        ModeBScreensaverAudioPcmQueue screensaverQueue = new ModeBScreensaverAudioPcmQueue();
        byte[] screensaverPcm = pcmSamples(400, 400, 400, 400);
        assertTrue(screensaverQueue.offer(screensaverPcm, 0, screensaverPcm.length, 0L));

        ModeBSafeMicrophoneManager.PlaybackPcmRingBuffer playbackBuffer =
                new ModeBSafeMicrophoneManager.PlaybackPcmRingBuffer(64);
        byte[] internalPcm = pcmSamples(300, 300, 300, 300);
        playbackBuffer.write(internalPcm, 0, internalPcm.length);

        byte[] micPcm = pcmSamples(900, 900, 900, 900);
        byte[] scratch = new byte[micPcm.length];
        byte[] preMixed = new byte[micPcm.length];

        // Mic is muted, internal is 300, screensaver is 400 -> final output = 0 + 300 + 400 = 700.
        ModeBSafeMicrophoneManager.mixPreScaledMicAndInternalChunk(
                micPcm, 0, micPcm.length, 4, playbackBuffer, scratch, preMixed, 0, true, 1.5f);

        List<Frame> forwarded = new ArrayList<>();
        ModeBAudioPcmFrameForwarder.forward(
                new Frame(preMixed, 0, preMixed.length, 0L),
                forwarded::add,
                screensaverQueue,
                44_100,
                true
        );

        assertEquals(1, forwarded.size());
        byte[] result = forwarded.get(0).getBuffer();
        for (int s = 0; s < 4; s++) {
            assertEquals(700, readSample(result, s));
        }
    }

    @Test
    public void runtimeManagerMixConfigUpdatesImmediatelyWithoutRecreatingManager() {
        ModeBSafeMicrophoneManager manager = new ModeBSafeMicrophoneManager(frame -> { });
        assertFalse(manager.isMixMicMuted());
        assertEquals(100, manager.getMixMicGainPercent());

        manager.setMixMicConfig(true, 260);
        assertTrue(manager.isMixMicMuted());
        assertEquals(200, manager.getMixMicGainPercent());

        manager.setMixMicConfig(false, -25);
        assertFalse(manager.isMixMicMuted());
        assertEquals(0, manager.getMixMicGainPercent());

        manager.setMixMicConfig(false, 135);
        assertFalse(manager.isMixMicMuted());
        assertEquals(135, manager.getMixMicGainPercent());
    }

    @Test
    public void playbackRingBufferWrapsAndDropsOverflowWithoutBlocking() {
        ModeBSafeMicrophoneManager.PlaybackPcmRingBuffer ring =
                new ModeBSafeMicrophoneManager.PlaybackPcmRingBuffer(8);
        ring.write(new byte[] { 1, 2, 3, 4, 5, 6 }, 0, 6);
        assertEquals(6, ring.availableBytes());

        byte[] firstOut = new byte[4];
        assertEquals(4, ring.readUpTo(firstOut, 4));
        assertArrayEquals(new byte[] { 1, 2, 3, 4 }, firstOut);

        // Wrap around and overflow old unread bytes (5, 6) when writing 8 fresh bytes.
        ring.write(new byte[] { 10, 11, 12, 13, 14, 15, 16, 17 }, 0, 8);
        assertEquals(8, ring.availableBytes());
        byte[] wrappedOut = new byte[8];
        assertEquals(8, ring.readUpTo(wrappedOut, 8));
        assertArrayEquals(new byte[] { 10, 11, 12, 13, 14, 15, 16, 17 }, wrappedOut);
    }

    @Test
    public void rejectsNullMediaProjection() {
        assertThrows(IllegalArgumentException.class, () -> new ModeBSafeMixAudioSource(null));
    }
}
