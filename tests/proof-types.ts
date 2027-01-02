import {
  canCloudWorkerReceive,
  canLocalHubMcpServe,
  canMirrorReceive,
  commitWithFencingToken,
  designateHub,
  evaluateCloudWorkerEligibility,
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
  transitionBlob,
  designateHub,
};
