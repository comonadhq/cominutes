# B06/S1 Mobile capture

[criterion:MOBILE1] The Expo app uses the light and dark palettes from DesignTokens. The waveform shows the last 32 levels. Each level stays between zero and one.

[criterion:OPUS1] Before storage, the recorder examines the headers and granule positions in each Ogg Opus stream for compliance with RFC 7845. It rejects invalid frame lengths and packets longer than 120 milliseconds under RFC 6716.

[criterion:PAIR1] The vault owner must accept the QR invitation before it expires. The paired state keeps only the Vault Hub address and public key.

[criterion:I4.3] The recorder accepts a flush interval of up to two seconds. After a crash, recovery restores each sealed chunk once and discards incomplete writes. Visibility and inference remain LocalOnly.

The recovery test uses files and synthetic audio. The Expo preview keeps the audio in memory.
