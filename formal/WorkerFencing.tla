---- MODULE WorkerFencing ----
EXTENDS Naturals

VARIABLES token, lastWrite, staleWrite

vars == <<token, lastWrite, staleWrite>>

Init ==
  /\ token = 1
  /\ lastWrite = 0
  /\ staleWrite = FALSE

Lease ==
  /\ token < 3
  /\ token' = token + 1
  /\ UNCHANGED <<lastWrite, staleWrite>>

Commit(presented) ==
  /\ presented = token
  /\ lastWrite' = presented
  /\ staleWrite' = (staleWrite \/ presented < token)
  /\ UNCHANGED token

Next ==
  \/ Lease
  \/ \E presented \in 0..3: Commit(presented)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ token \in 1..3
  /\ lastWrite \in 0..3
  /\ staleWrite \in BOOLEAN

NoStaleCommit ==
  ~staleWrite
====
