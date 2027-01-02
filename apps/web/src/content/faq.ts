type Faq = { question: string; answer: string };

export const faqs: readonly Faq[] = [
  {
    question: "What is CoMinutes?",
    answer:
      "CoMinutes is an open-source, local-first meeting recorder for Mac. It records your microphone and system audio, transcribes them and writes notes that link back to the audio. Recordings and transcripts live in a vault on your own device. Comonad Limited builds it and publishes the source on GitHub.",
  },
  {
    question: "Can I download CoMinutes for Mac today?",
    answer:
      "Not as a packaged app yet. CoMinutes is pre-release. Recording, Plaud import, the searchable vault and the command-line tool are already merged in the public repository, so developers can build from source. Everyone else can join the waitlist and get one email when the first Mac release is ready.",
  },
  {
    question: "Which Macs will CoMinutes support?",
    answer:
      "The Mac capture code targets macOS 14 and later. On macOS 14.2 and later it uses Core Audio process taps to record system audio, with ScreenCaptureKit as a fallback. Final system requirements will be confirmed with the first Mac release. Local transcription speed will depend on your hardware.",
  },
  {
    question: "Is CoMinutes open source?",
    answer:
      "Yes. The CoMinutes source code is published on GitHub under the GNU Affero General Public License, version 3. You can read, run, modify and share it under those terms. If you run a modified version as a network service, the licence requires you to offer its source to users.",
  },
  {
    question: "Does CoMinutes upload my recordings?",
    answer:
      "No, not by default. Every recording starts with a local-only policy, so 0 bytes of audio or text are uploaded. You can opt in to a cloud AI provider for a specific recording, separately for audio and text, using your own API key. That choice is always yours.",
  },
  {
    question: "How does local transcription work?",
    answer:
      "CoMinutes runs speech recognition on your Mac through local engines such as whisper.cpp. A local language model, served by Ollama or MLX, can then draft structured notes. Each decision and action item cites the moment in the audio it came from, so you can click through and check it.",
  },
  {
    question: "Where are my transcripts stored?",
    answer:
      "Transcripts, notes and the search index are stored in a SQLite database inside your vault folder. Audio is stored alongside it as files identified by their SHA-256 digest. Search uses SQLite full-text indexing, so it works offline. You're responsible for backing up that folder like any other files.",
  },
  {
    question: "Can I import recordings from a Plaud Note?",
    answer:
      "Yes. CoMinutes can import a Plaud export ZIP, including audio, transcripts and summaries. It can also pull new recordings from a Plaud Note over local Bluetooth using plaud-link. Only the Plaud Note NB-100 is verified so far. CoMinutes is independent and isn't affiliated with Plaud.",
  },
  {
    question: "Does plaud-link need a Plaud account?",
    answer:
      "For the first setup on current Plaud Note firmware, yes. A one-time key setup contacts your own Plaud account and stores the device keys in your Mac's Keychain. After that, recordings move over local Bluetooth. Pulling a recording leaves the original on the device unless you choose to delete it.",
  },
  {
    question: "Will there be a mobile app or access for AI assistants?",
    answer:
      "Both are planned after the first Mac release. The roadmap covers iPhone and Android apps, speaker recognition with voiceprints that stay on your devices, and remote access for AI assistants over MCP. That access is designed to be read-only by default and limited to recordings you choose to share.",
  },
  {
    question: "What happens when I join the waitlist?",
    answer:
      "We store your email address with our email provider, Resend, and use it to tell you when CoMinutes for Mac launches. Joining is optional and based on your consent. You can unsubscribe or ask us to delete your address at any time. The privacy policy explains the details.",
  },
];
