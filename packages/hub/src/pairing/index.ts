export {
  canonicalPairingTranscript,
  parseCompletePairingRequest,
  signPairingProof,
  verifyPairingProofSignature,
  type CompletePairingRequest,
  type PairingProtocolError,
  type SignPairingProofInput,
} from "./protocol";
export {
  PAIRING_QR_PREFIX,
  decodePairingQrPayload,
  encodePairingQrPayload,
  generateVerificationCode,
  normalizeVerificationCode,
  type PairingQrError,
  type PairingQrPayload,
} from "./qr";
export {
  DEFAULT_MAX_PAIRING_ATTEMPTS,
  DEFAULT_PAIRING_TTL_MS,
  createPairingService,
  type CreatePairingSessionInput,
  type PairingError,
  type PairingService,
  type PairingServiceDeps,
  type PairingSession,
} from "./service";
