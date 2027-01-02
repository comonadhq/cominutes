import type {
  BlobId,
  BlobStore,
  CryptoHashAdapter,
  Result,
} from "@cominutes/core";

export type MobileAudioChunk = {
  readonly sequence: number;
  readonly durationMs: number;
  readonly bytes: Uint8Array;
};

export type MobileSessionMeta = {
  readonly sessionId: string;
  readonly flushIntervalMs: number;
  readonly sampleRate: 48000;
  readonly codec: "ogg-opus";
  readonly visibility: "LocalOnly";
  readonly inferencePolicy: "LocalOnly";
};

export type MobileRecoveredRecording = MobileSessionMeta & {
  readonly blobId: BlobId;
  readonly byteLength: number;
  readonly chunkCount: number;
  readonly durationMs: number;
  readonly recovered: boolean;
  readonly discardedTempFiles: number;
  readonly discardedCorruptChunks: number;
};

export type MobileCaptureError =
  | "invalid-session"
  | "invalid-interval"
  | "invalid-transition"
  | "invalid-sequence"
  | "invalid-duration"
  | "occupied"
  | "corrupt-chunk"
  | "invalid-metadata"
  | "empty-recording"
  | "storage"
  | "encoder"
  | "persistence";

export type CaptureResult<T> = Result<T, MobileCaptureError>;

export type MobileCaptureState =
  | { readonly kind: "Idle" }
  | { readonly kind: "Starting"; readonly meta: MobileSessionMeta }
  | {
      readonly kind: "Recording";
      readonly meta: MobileSessionMeta;
      readonly sequence: number;
      readonly durationMs: number;
    }
  | { readonly kind: "Sealed"; readonly recording: MobileRecoveredRecording }
  | { readonly kind: "Failed"; readonly error: MobileCaptureError };

export interface MobileCaptureStorageAdapter {
  tryClaim(sessionId: string): Promise<(() => void) | undefined>;
  listSessions(): Promise<readonly string[]>;
  createDirectoryExclusive(sessionId: string): Promise<boolean>;
  isSymbolicLink(path: string): Promise<boolean>;
  listFiles(sessionId: string): Promise<readonly string[]>;
  writeExclusive(path: string, bytes: Uint8Array): Promise<void>;
  read(path: string): Promise<Uint8Array>;
  promoteExclusive(temp: string, final: string): Promise<void>;
  removeTemp(path: string): Promise<void>;
  removeEmptySession(sessionId: string): Promise<void>;
  removeSession(sessionId: string): Promise<void>;
}

export interface MobileCaptureVault {
  hash: CryptoHashAdapter;
  blobs: Pick<BlobStore, "putBlob">;
  find(sessionId: string): Promise<MobileRecoveredRecording | undefined>;
  insertExclusive(recording: MobileRecoveredRecording): Promise<void>;
}

export interface BackgroundEncoder {
  start(
    meta: MobileSessionMeta,
    onChunk: (chunk: MobileAudioChunk) => Promise<CaptureResult<void>>,
  ): Promise<{
    stop(complete: (finalChunk?: MobileAudioChunk) => void): Promise<void>;
  }>;
}
