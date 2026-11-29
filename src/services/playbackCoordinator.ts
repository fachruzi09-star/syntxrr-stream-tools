export type CoordinatedChannelId = 'song_request' | 'local_audio' | 'studio_audio';

export type CoordinatedPlaybackStatus =
  | 'idle'
  | 'searching'
  | 'preparing'
  | 'buffering'
  | 'playing'
  | 'paused'
  | 'skipped'
  | 'completed'
  | 'failed'
  | 'waiting_for_source';

export interface CoordinatedPlaybackSnapshot {
  activeChannel: CoordinatedChannelId | null;
  status: CoordinatedPlaybackStatus;
  trackId: string | null;
  title: string;
  artist: string;
  requester?: string;
  provider?: string;
  volume: number; // 0..100
  muted: boolean;
  errorMessage: string | null;
  updatedAt: number;
}

export interface ChannelPauseHandle {
  pauseForFocusLoss: () => Promise<void> | void;
}

type SnapshotListener = (snapshot: CoordinatedPlaybackSnapshot) => void;

class PlaybackCoordinator {
  private channels = new Map<CoordinatedChannelId, ChannelPauseHandle>();
  private listeners = new Set<SnapshotListener>();
  private snapshot: CoordinatedPlaybackSnapshot = {
    activeChannel: null,
    status: 'idle',
    trackId: null,
    title: '',
    artist: '',
    volume: 85,
    muted: false,
    errorMessage: null,
    updatedAt: Date.now(),
  };

  registerChannel(channelId: CoordinatedChannelId, handle: ChannelPauseHandle): () => void {
    this.channels.set(channelId, handle);
    return () => {
      if (this.channels.get(channelId) === handle) {
        this.channels.delete(channelId);
      }
    };
  }

  subscribe(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    listener({ ...this.snapshot });
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): CoordinatedPlaybackSnapshot {
    return { ...this.snapshot };
  }

  private emit(): void {
    const copy = { ...this.snapshot };
    this.listeners.forEach((listener) => listener(copy));
  }

  /**
   * Pastikan hanya satu pemutar musik utama yang berjalan pada saat bersamaan
   * tanpa memblokir TTS atau Soundboard SFX.
   */
  async acquireMusicFocus(channelId: CoordinatedChannelId): Promise<void> {
    const pausePromises: Array<Promise<void> | void> = [];
    this.channels.forEach((handle, existingChannelId) => {
      if (existingChannelId !== channelId) {
        try {
          pausePromises.push(handle.pauseForFocusLoss());
        } catch {
          // ignore channel pause errors
        }
      }
    });
    if (pausePromises.length > 0) {
      await Promise.allSettled(pausePromises);
    }
    if (this.snapshot.activeChannel !== channelId) {
      this.snapshot = {
        ...this.snapshot,
        activeChannel: channelId,
        updatedAt: Date.now(),
      };
      this.emit();
    }
  }

  reportChannelState(
    channelId: CoordinatedChannelId,
    update: Partial<Omit<CoordinatedPlaybackSnapshot, 'activeChannel' | 'updatedAt'>>
  ): void {
    const isStartingOrActive =
      update.status === 'playing' ||
      update.status === 'preparing' ||
      update.status === 'buffering' ||
      update.status === 'searching';

    if (
      this.snapshot.activeChannel &&
      this.snapshot.activeChannel !== channelId &&
      !isStartingOrActive
    ) {
      return;
    }

    this.snapshot = {
      ...this.snapshot,
      ...update,
      activeChannel:
        update.status === 'idle' || update.status === 'completed' || update.status === 'skipped'
          ? this.snapshot.activeChannel === channelId
            ? null
            : this.snapshot.activeChannel
          : channelId,
      updatedAt: Date.now(),
    };
    this.emit();
  }

  reset(): void {
    this.snapshot = {
      activeChannel: null,
      status: 'idle',
      trackId: null,
      title: '',
      artist: '',
      volume: this.snapshot.volume,
      muted: this.snapshot.muted,
      errorMessage: null,
      updatedAt: Date.now(),
    };
    this.emit();
  }
}

export const playbackCoordinator = new PlaybackCoordinator();
