package com.syntxrr.streamtools;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

/** Pure Java unit tests verifying NativeLiveRuntime tracks native-handled chat commands honestly. */
public class NativeLiveRuntimeCommandProcessedTest {

    @Test
    public void recordCommandProcessedByNativeIncrementsCounterAndSerializesStatsJson() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(42L);

        assertEquals(0L, runtime.getCmdProcessedByNativeCount());
        runtime.recordCommandProcessedByNative(42L, 7L, "processed_by_native_song_request", "playing_background");

        assertEquals(1L, runtime.getCmdProcessedByNativeCount());
        assertEquals("processed_by_native_song_request", runtime.getLastCmdDispatchStage());
        assertEquals("playing_background", runtime.getLastCmdDispatchReason());

        String json = runtime.statsJson();
        assertTrue(json.contains("\"cmdProcessedByNative\":1"));
        assertTrue(json.contains("\"lastCmdDispatchStage\":\"processed_by_native_song_request\""));
        assertTrue(json.contains("\"lastCmdDispatchReason\":\"playing_background\""));
    }

    @Test
    public void beginSessionResetsNativeProcessedCounter() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(10L);
        runtime.recordCommandProcessedByNative(10L, 1L, "", "ok");
        assertEquals(1L, runtime.getCmdProcessedByNativeCount());

        runtime.beginSession(11L);
        assertEquals(0L, runtime.getCmdProcessedByNativeCount());
        assertEquals("none", runtime.getLastCmdDispatchStage());
    }
}
