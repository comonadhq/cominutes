export const CLI_PACKAGE = "@cominutes/cli" as const;

export {
  computeOggPageCrc32,
  parseOggOpusStream,
  parseOpusPacketSamples,
  type OggOpusError,
  type OggOpusMetadata,
} from "./ogg-opus";

export {
  CLI_CAPABILITY_COMMANDS,
  CLI_VERSION,
  formatCliError,
  formatHelpText,
  parseCliArgs,
  runCli,
  type CliCapabilityDescriptor,
  type CliCommand,
  type CliDeps,
  type CliExitResult,
  type CliRecordingSummary,
  type CliTranscriptSegment,
} from "./commands";
