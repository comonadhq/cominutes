---- MODULE LocalOnlyBarrier ----
EXTENDS FiniteSets

CONSTANTS Visibilities

VARIABLES cloudHas, mirrorHas, visibility

vars == <<cloudHas, mirrorHas, visibility>>

Local == {"LocalOnly", "HubMcpOnly"}
CloudOk == {"CloudMirrorEncrypted", "CloudMirrorPlaintext"}

Init ==
  /\ visibility = "LocalOnly"
  /\ cloudHas = FALSE
  /\ mirrorHas = FALSE

SetVisibility(v) ==
  /\ visibility' = v
  /\ cloudHas' = FALSE
  /\ mirrorHas' = FALSE

SendCloud ==
  /\ visibility \in CloudOk
  /\ cloudHas' = TRUE
  /\ UNCHANGED <<mirrorHas, visibility>>

SendMirror ==
  /\ visibility \in CloudOk
  /\ mirrorHas' = TRUE
  /\ UNCHANGED <<cloudHas, visibility>>

Next ==
  \/ \E v \in Visibilities: SetVisibility(v)
  \/ SendCloud
  \/ SendMirror

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ visibility \in Visibilities
  /\ cloudHas \in BOOLEAN
  /\ mirrorHas \in BOOLEAN

LocalOnlyBarrier ==
  visibility \in Local => (~cloudHas /\ ~mirrorHas)
====
