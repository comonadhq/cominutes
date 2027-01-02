import {
  applySyncOps,
  canCloudWorkerReceive,
  canLocalHubMcpServe,
  canMirrorReceive,
  commitWithFencingToken,
  designateHub,
  emptySyncLogState,
  evaluateCloudWorkerEligibility,
  materializeVaultState,
  mergeSyncLogStates,
  parseSyncOpJson,
  parseVaultArchive,
  recordingInference,
  recordingVisibility,
  serializeSyncOp,
  serializeVaultArchive,
  transitionBlob,
  type SyncOp,
  type VaultArchive,
} from "../packages/core/src/index";
import { scanCore, scanWorkspaceBoundaries } from "../tooling/boundaries";

export const syncOpRoundTrip = (op: SyncOp) =>
  parseSyncOpJson(serializeSyncOp(op));

export const vaultArchiveRoundTrip = (archive: VaultArchive) =>
  parseVaultArchive(serializeVaultArchive(archive));

export const arrows = {
  scanCore,
  scanWorkspaceBoundaries,
  commitWithFencingToken,
  canCloudWorkerReceive,
  canLocalHubMcpServe,
  canMirrorReceive,
  evaluateCloudWorkerEligibility,
  recordingInference,
  recordingVisibility,
  transitionBlob,
  designateHub,
  emptySyncLogState,
  applySyncOps,
  mergeSyncLogStates,
  materializeVaultState,
  serializeSyncOp,
  parseSyncOpJson,
  serializeVaultArchive,
  parseVaultArchive,
  syncOpRoundTrip,
  vaultArchiveRoundTrip,
};
