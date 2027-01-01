import {
  canCloudWorkerReceive,
  canMirrorReceive,
  commitWithFencingToken,
  designateHub,
} from "../packages/core/src/index";
import { scanCore } from "../tooling/boundaries";

export const arrows = {
  scanCore,
  commitWithFencingToken,
  canCloudWorkerReceive,
  canMirrorReceive,
  designateHub,
};
