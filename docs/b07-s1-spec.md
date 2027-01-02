# B07/S1 People and voiceprints

[criterion:PEOPLE1] The directory stores each person and rejects an alias with an incorrect normalised value. It removes outer spaces and converts aliases to lowercase in Unicode NFC form.

[criterion:MATCH1] The matcher needs two distinct confirmed samples before it can label a speaker automatically.

[criterion:DELETE1] After `DeleteVoiceprints`, each device rejects old samples. The owner can keep names or replace them with "Anonymous Speaker" and remove aliases.

[criterion:I4.2] Before export to the cloud or a mirror, the barrier rejects voiceprint fields in objects and nested JSON. It also rejects these fields in malformed or incomplete JSON.
