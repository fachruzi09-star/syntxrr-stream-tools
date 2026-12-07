import type { LocalAudioTrackMeta, SongRequest } from '../types';

/**
 * Pure playlist stepping helper for local audio playback (used by App transport & HUD Prev/Next).
 */
export function stepLocalPlaylistTrack(
  tracks: LocalAudioTrackMeta[],
  currentTrackId: string | null | undefined,
  direction: 'prev' | 'next',
): LocalAudioTrackMeta | null {
  if (!Array.isArray(tracks) || tracks.length === 0) {
    return null;
  }
  const currentIndex = currentTrackId
    ? tracks.findIndex((track) => track.id === currentTrackId)
    : -1;

  if (direction === 'next') {
    const nextIndex = currentIndex >= 0 ? (currentIndex + 1) % tracks.length : 0;
    return tracks[nextIndex] || null;
  }

  const prevIndex =
    currentIndex >= 0 ? (currentIndex - 1 + tracks.length) % tracks.length : tracks.length - 1;
  return tracks[prevIndex] || null;
}

export function buildLocalSongRequestView(
  track: LocalAudioTrackMeta,
  status: SongRequest['status'] = 'playing',
): SongRequest {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    duration: track.duration || 180,
    requesterName: 'Streamer',
    platform: 'Local',
    status,
    requestedAt: track.addedAt || Date.now(),
    source: 'local',
  };
}
