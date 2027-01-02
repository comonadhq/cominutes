---- MODULE LocalOnlyBarrier ----
EXTENDS Naturals, FiniteSets

CONSTANTS StagePolicies, Visibilities, MaxGen

VARIABLES
  audioPolicy,
  textPolicy,
  visibility,
  audioGen,
  textGen,
  visGen,
  inFlightAudio,
  inFlightText,
  mirrorHas,
  pendingTombstone,
  pendingAudioCancel,
  pendingTextCancel,
  committedAudioViolation,
  committedTextViolation,
  postDowngradeDispatch

vars == <<
  audioPolicy,
  textPolicy,
  visibility,
  audioGen,
  textGen,
  visGen,
  inFlightAudio,
  inFlightText,
  mirrorHas,
  pendingTombstone,
  pendingAudioCancel,
  pendingTextCancel,
  committedAudioViolation,
  committedTextViolation,
  postDowngradeDispatch
>>

MirrorForbidden == {"LocalOnly", "HubMcpOnly"}
MirrorOk == {"CloudMirrorEncrypted", "CloudMirrorPlaintext"}

Init ==
  /\ audioPolicy = "LocalOnly"
  /\ textPolicy = "LocalOnly"
  /\ visibility = "LocalOnly"
  /\ audioGen = 1
  /\ textGen = 1
  /\ visGen = 1
  /\ inFlightAudio = {}
  /\ inFlightText = {}
  /\ mirrorHas = FALSE
  /\ pendingTombstone = FALSE
  /\ pendingAudioCancel = FALSE
  /\ pendingTextCancel = FALSE
  /\ committedAudioViolation = FALSE
  /\ committedTextViolation = FALSE
  /\ postDowngradeDispatch = FALSE

SetAudioPolicy(p) ==
  /\ p \in StagePolicies
  /\ p /= audioPolicy
  /\ audioGen < MaxGen
  /\ audioPolicy' = p
  /\ audioGen' = audioGen + 1
  /\ pendingAudioCancel' = (p = "LocalOnly" /\ inFlightAudio /= {})
  /\ UNCHANGED <<
       textPolicy,
       visibility,
       textGen,
       visGen,
       inFlightAudio,
       inFlightText,
       mirrorHas,
       pendingTombstone,
       pendingTextCancel,
       committedAudioViolation,
       committedTextViolation,
       postDowngradeDispatch
     >>

SetTextPolicy(p) ==
  /\ p \in StagePolicies
  /\ p /= textPolicy
  /\ textGen < MaxGen
  /\ textPolicy' = p
  /\ textGen' = textGen + 1
  /\ pendingTextCancel' = (p = "LocalOnly" /\ inFlightText /= {})
  /\ UNCHANGED <<
       audioPolicy,
       visibility,
       audioGen,
       visGen,
       inFlightAudio,
       inFlightText,
       mirrorHas,
       pendingTombstone,
       pendingAudioCancel,
       committedAudioViolation,
       committedTextViolation,
       postDowngradeDispatch
     >>

SetVisibility(v) ==
  /\ v \in Visibilities
  /\ v /= visibility
  /\ visGen < MaxGen
  /\ visibility' = v
  /\ visGen' = visGen + 1
  /\ pendingTombstone' = (v \in MirrorForbidden /\ mirrorHas)
  /\ UNCHANGED <<
       audioPolicy,
       textPolicy,
       audioGen,
       textGen,
       inFlightAudio,
       inFlightText,
       mirrorHas,
       pendingAudioCancel,
       pendingTextCancel,
       committedAudioViolation,
       committedTextViolation,
       postDowngradeDispatch
     >>

SendCloudAudio ==
  /\ audioPolicy = "CloudAllowed"
  /\ ~pendingAudioCancel
  /\ inFlightAudio' = inFlightAudio \cup {audioGen}
  /\ postDowngradeDispatch' = (postDowngradeDispatch \/ audioPolicy = "LocalOnly")
  /\ UNCHANGED <<
       audioPolicy,
       textPolicy,
       visibility,
       audioGen,
       textGen,
       visGen,
       inFlightText,
       mirrorHas,
       pendingTombstone,
       pendingAudioCancel,
       pendingTextCancel,
       committedAudioViolation,
       committedTextViolation
     >>

SendCloudText ==
  /\ textPolicy = "CloudAllowed"
  /\ ~pendingTextCancel
  /\ inFlightText' = inFlightText \cup {textGen}
  /\ postDowngradeDispatch' = (postDowngradeDispatch \/ textPolicy = "LocalOnly")
  /\ UNCHANGED <<
       audioPolicy,
       textPolicy,
       visibility,
       audioGen,
       textGen,
       visGen,
       inFlightAudio,
       mirrorHas,
       pendingTombstone,
       pendingAudioCancel,
       pendingTextCancel,
       committedAudioViolation,
       committedTextViolation
     >>

CommitCloudAudio(g) ==
  /\ g \in inFlightAudio
  /\ audioPolicy = "CloudAllowed" /\ g = audioGen
  /\ inFlightAudio' = inFlightAudio \ {g}
  /\ committedAudioViolation' = (committedAudioViolation \/ audioPolicy /= "CloudAllowed" \/ g /= audioGen)
  /\ UNCHANGED <<
       audioPolicy,
       textPolicy,
       visibility,
       audioGen,
       textGen,
       visGen,
       inFlightText,
       mirrorHas,
       pendingTombstone,
       pendingAudioCancel,
       pendingTextCancel,
       committedTextViolation,
       postDowngradeDispatch
     >>

CommitCloudText(g) ==
  /\ g \in inFlightText
  /\ textPolicy = "CloudAllowed" /\ g = textGen
  /\ inFlightText' = inFlightText \ {g}
  /\ committedTextViolation' = (committedTextViolation \/ textPolicy /= "CloudAllowed" \/ g /= textGen)
  /\ UNCHANGED <<
       audioPolicy,
       textPolicy,
       visibility,
       audioGen,
       textGen,
       visGen,
       inFlightAudio,
       mirrorHas,
       pendingTombstone,
       pendingAudioCancel,
       pendingTextCancel,
       committedAudioViolation,
       postDowngradeDispatch
     >>

CancelInFlightCloudLease ==
  \/ /\ pendingAudioCancel
     /\ inFlightAudio' = {}
     /\ pendingAudioCancel' = FALSE
     /\ UNCHANGED <<
          audioPolicy,
          textPolicy,
          visibility,
          audioGen,
          textGen,
          visGen,
          inFlightText,
          mirrorHas,
          pendingTombstone,
          pendingTextCancel,
          committedAudioViolation,
          committedTextViolation,
          postDowngradeDispatch
        >>
  \/ /\ pendingTextCancel
     /\ inFlightText' = {}
     /\ pendingTextCancel' = FALSE
     /\ UNCHANGED <<
          audioPolicy,
          textPolicy,
          visibility,
          audioGen,
          textGen,
          visGen,
          inFlightAudio,
          mirrorHas,
          pendingTombstone,
          pendingAudioCancel,
          committedAudioViolation,
          committedTextViolation,
          postDowngradeDispatch
        >>

SendMirror ==
  /\ visibility \in MirrorOk
  /\ ~pendingTombstone
  /\ mirrorHas' = TRUE
  /\ UNCHANGED <<
       audioPolicy,
       textPolicy,
       visibility,
       audioGen,
       textGen,
       visGen,
       inFlightAudio,
       inFlightText,
       pendingTombstone,
       pendingAudioCancel,
       pendingTextCancel,
       committedAudioViolation,
       committedTextViolation,
       postDowngradeDispatch
     >>

MirrorApplyTombstone ==
  /\ pendingTombstone
  /\ mirrorHas' = FALSE
  /\ pendingTombstone' = FALSE
  /\ UNCHANGED <<
       audioPolicy,
       textPolicy,
       visibility,
       audioGen,
       textGen,
       visGen,
       inFlightAudio,
       inFlightText,
       pendingAudioCancel,
       pendingTextCancel,
       committedAudioViolation,
       committedTextViolation,
       postDowngradeDispatch
     >>

Quiescent ==
  /\ ~pendingTombstone
  /\ ~pendingAudioCancel
  /\ ~pendingTextCancel
  /\ UNCHANGED vars

Next ==
  \/ \E p \in StagePolicies: SetAudioPolicy(p)
  \/ \E p \in StagePolicies: SetTextPolicy(p)
  \/ \E v \in Visibilities: SetVisibility(v)
  \/ SendCloudAudio
  \/ SendCloudText
  \/ \E g \in inFlightAudio: CommitCloudAudio(g)
  \/ \E g \in inFlightText: CommitCloudText(g)
  \/ CancelInFlightCloudLease
  \/ SendMirror
  \/ MirrorApplyTombstone
  \/ Quiescent

Fairness ==
  /\ WF_vars(CancelInFlightCloudLease)
  /\ WF_vars(MirrorApplyTombstone)

Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK ==
  /\ audioPolicy \in StagePolicies
  /\ textPolicy \in StagePolicies
  /\ visibility \in Visibilities
  /\ audioGen \in 1..MaxGen
  /\ textGen \in 1..MaxGen
  /\ visGen \in 1..MaxGen
  /\ inFlightAudio \subseteq 1..MaxGen
  /\ inFlightText \subseteq 1..MaxGen
  /\ mirrorHas \in BOOLEAN
  /\ pendingTombstone \in BOOLEAN
  /\ pendingAudioCancel \in BOOLEAN
  /\ pendingTextCancel \in BOOLEAN
  /\ committedAudioViolation \in BOOLEAN
  /\ committedTextViolation \in BOOLEAN
  /\ postDowngradeDispatch \in BOOLEAN

NoForbiddenAudioCommit == ~committedAudioViolation

NoForbiddenTextCommit == ~committedTextViolation

NoPostDowngradeDispatch == ~postDowngradeDispatch

LocalOnlyAudioNeverInCloud ==
  (audioPolicy = "LocalOnly" /\ ~pendingAudioCancel) => (inFlightAudio = {})

LocalOnlyTextNeverInCloud ==
  (textPolicy = "LocalOnly" /\ ~pendingTextCancel) => (inFlightText = {})

LocalOnlyOrHubMcpNeverMirrored ==
  (visibility \in MirrorForbidden /\ ~pendingTombstone) => ~mirrorHas

PendingDowngradeConsistent ==
  /\ (pendingAudioCancel => (audioPolicy = "LocalOnly" /\ inFlightAudio /= {}))
  /\ (pendingTextCancel => (textPolicy = "LocalOnly" /\ inFlightText /= {}))
  /\ (pendingTombstone => (visibility \in MirrorForbidden /\ mirrorHas))

LocalOnlyBarrier ==
  /\ LocalOnlyAudioNeverInCloud
  /\ LocalOnlyTextNeverInCloud
  /\ LocalOnlyOrHubMcpNeverMirrored
  /\ NoForbiddenAudioCommit
  /\ NoForbiddenTextCommit
  /\ NoPostDowngradeDispatch

TombstoneEventuallyDrains ==
  [](pendingTombstone => <>(~pendingTombstone))

CloudCancelEventuallyDrains ==
  /\ [](pendingAudioCancel => <>(~pendingAudioCancel))
  /\ [](pendingTextCancel => <>(~pendingTextCancel))
====
