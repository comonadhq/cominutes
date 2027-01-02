import {
  canCloudWorkerReceive,
  canLocalHubMcpServe,
  canMirrorReceive,
  commitWithFencingToken,
  designateHub,
  evaluateCloudWorkerEligibility,
  recordingInference,
  recordingVisibility,
  transitionBlob,
} from "../packages/core/src/index";
import { scanCore, scanWorkspaceBoundaries } from "../tooling/boundaries";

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
};
