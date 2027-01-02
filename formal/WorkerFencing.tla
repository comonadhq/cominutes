---- MODULE WorkerFencing ----
EXTENDS Naturals, FiniteSets

CONSTANTS Workers, MaxEpoch, MaxToken

VARIABLES
  epoch,
  token,
  activeWorker,
  activeEpoch,
  activeToken,
  inFlight,
  committedEpoch,
  committedToken,
  staleCommit

vars == <<
  epoch,
  token,
  activeWorker,
  activeEpoch,
  activeToken,
  inFlight,
  committedEpoch,
  committedToken,
  staleCommit
>>

Messages == [worker: Workers, epoch: 1..MaxEpoch, token: 1..MaxToken]

Init ==
  /\ epoch = 1
  /\ token = 0
  /\ activeWorker = "none"
  /\ activeEpoch = 0
  /\ activeToken = 0
  /\ inFlight = {}
  /\ committedEpoch = 0
  /\ committedToken = 0
  /\ staleCommit = FALSE

Lease(w) ==
  /\ activeWorker = "none"
  /\ committedToken = 0
  /\ token < MaxToken
  /\ token' = token + 1
  /\ activeWorker' = w
  /\ activeEpoch' = epoch
  /\ activeToken' = token + 1
  /\ inFlight' = inFlight \cup {[worker |-> w, epoch |-> epoch, token |-> token + 1]}
  /\ UNCHANGED <<epoch, committedEpoch, committedToken, staleCommit>>

ExpireLease ==
  /\ activeWorker /= "none"
  /\ activeWorker' = "none"
  /\ activeEpoch' = 0
  /\ activeToken' = 0
  /\ UNCHANGED <<epoch, token, inFlight, committedEpoch, committedToken, staleCommit>>

HandoverHub ==
  /\ epoch < MaxEpoch
  /\ committedToken = 0
  /\ epoch' = epoch + 1
  /\ token' = 0
  /\ activeWorker' = "none"
  /\ activeEpoch' = 0
  /\ activeToken' = 0
  /\ UNCHANGED <<inFlight, committedEpoch, committedToken, staleCommit>>

Commit(m) ==
  /\ m \in inFlight
  /\ m.epoch = epoch /\ m.epoch = activeEpoch
  /\ m.token = token /\ m.token = activeToken
  /\ activeWorker = m.worker /\ committedToken = 0
  /\ committedEpoch' = m.epoch
  /\ committedToken' = m.token
  /\ activeWorker' = "none"
  /\ activeEpoch' = 0
  /\ activeToken' = 0
  /\ inFlight' = inFlight \ {m}
  /\ staleCommit' = (
       staleCommit
       \/ m.epoch /= epoch
       \/ m.epoch /= activeEpoch
       \/ m.token /= token
       \/ m.token /= activeToken
       \/ activeWorker /= m.worker
       \/ committedToken /= 0
     )
  /\ UNCHANGED <<epoch, token>>

RejectStaleCommit(m) ==
  /\ m \in inFlight
  /\ (
       m.epoch /= epoch
       \/ m.epoch /= activeEpoch
       \/ m.token /= token
       \/ m.token /= activeToken
       \/ activeWorker /= m.worker
       \/ committedToken /= 0
     )
  /\ inFlight' = inFlight \ {m}
  /\ UNCHANGED <<epoch, token, activeWorker, activeEpoch, activeToken, committedEpoch, committedToken, staleCommit>>

Quiescent ==
  /\ activeWorker = "none"
  /\ inFlight = {}
  /\ (committedToken > 0 \/ (epoch = MaxEpoch /\ token = MaxToken))
  /\ UNCHANGED vars

Next ==
  \/ \E w \in Workers: Lease(w)
  \/ ExpireLease
  \/ HandoverHub
  \/ \E m \in inFlight: Commit(m)
  \/ \E m \in inFlight: RejectStaleCommit(m)
  \/ Quiescent

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ epoch \in 1..MaxEpoch
  /\ token \in 0..MaxToken
  /\ activeWorker \in Workers \cup {"none"}
  /\ activeEpoch \in 0..MaxEpoch
  /\ activeToken \in 0..MaxToken
  /\ inFlight \subseteq Messages
  /\ committedEpoch \in 0..MaxEpoch
  /\ committedToken \in 0..MaxToken
  /\ staleCommit \in BOOLEAN

NoStaleCommit ==
  /\ ~staleCommit
  /\ (committedToken > 0 => (committedEpoch = epoch /\ committedToken = token))
====
