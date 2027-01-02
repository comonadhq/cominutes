---- MODULE LocalOnlyBarrier ----
EXTENDS FiniteSets

CONSTANTS StagePolicies, Visibilities

VARIABLES audioPolicy, textPolicy, visibility, cloudHasAudio, cloudHasText, mirrorHas

vars == <<audioPolicy, textPolicy, visibility, cloudHasAudio, cloudHasText, mirrorHas>>

LocalVis == {"LocalOnly", "HubMcpOnly"}
CloudMirrorOk == {"CloudMirrorEncrypted", "CloudMirrorPlaintext"}

Init ==
  /\ audioPolicy = "LocalOnly"
  /\ textPolicy = "LocalOnly"
  /\ visibility = "LocalOnly"
  /\ cloudHasAudio = FALSE
  /\ cloudHasText = FALSE
  /\ mirrorHas = FALSE

SetAudioPolicy(p) ==
  /\ audioPolicy' = p
  /\ cloudHasAudio' = FALSE
  /\ UNCHANGED <<textPolicy, visibility, cloudHasText, mirrorHas>>

SetTextPolicy(p) ==
  /\ textPolicy' = p
  /\ cloudHasText' = FALSE
  /\ UNCHANGED <<audioPolicy, visibility, cloudHasAudio, mirrorHas>>

SetVisibility(v) ==
  /\ visibility' = v
  /\ mirrorHas' = FALSE
  /\ UNCHANGED <<audioPolicy, textPolicy, cloudHasAudio, cloudHasText>>

SendCloudAudio ==
  /\ audioPolicy = "CloudAllowed"
  /\ cloudHasAudio' = TRUE
  /\ UNCHANGED <<audioPolicy, textPolicy, visibility, cloudHasText, mirrorHas>>

SendCloudText ==
  /\ textPolicy = "CloudAllowed"
  /\ cloudHasText' = TRUE
  /\ UNCHANGED <<audioPolicy, textPolicy, visibility, cloudHasAudio, mirrorHas>>

SendMirror ==
  /\ visibility \in CloudMirrorOk
  /\ mirrorHas' = TRUE
  /\ UNCHANGED <<audioPolicy, textPolicy, visibility, cloudHasAudio, cloudHasText>>

Next ==
  \/ \E p \in StagePolicies: SetAudioPolicy(p)
  \/ \E p \in StagePolicies: SetTextPolicy(p)
  \/ \E v \in Visibilities: SetVisibility(v)
  \/ SendCloudAudio
  \/ SendCloudText
  \/ SendMirror

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ audioPolicy \in StagePolicies
  /\ textPolicy \in StagePolicies
  /\ visibility \in Visibilities
  /\ cloudHasAudio \in BOOLEAN
  /\ cloudHasText \in BOOLEAN
  /\ mirrorHas \in BOOLEAN

LocalOnlyBarrier ==
  /\ (audioPolicy = "LocalOnly" => ~cloudHasAudio)
  /\ (textPolicy = "LocalOnly" => ~cloudHasText)
  /\ (visibility \in LocalVis => ~mirrorHas)
====
