---- MODULE HubHandover ----
EXTENDS Naturals, FiniteSets

CONSTANTS Devices

VARIABLES hubs, verified

vars == <<hubs, verified>>

Init ==
  /\ hubs = {}
  /\ verified = {}

Verify(d) ==
  /\ verified' = verified \cup {d}
  /\ UNCHANGED hubs

Activate(d) ==
  /\ hubs = {}
  /\ d \in verified
  /\ hubs' = hubs \cup {d}
  /\ UNCHANGED verified

Handover(from, to) ==
  /\ hubs = {from}
  /\ to \in verified
  /\ hubs' = {to}
  /\ UNCHANGED verified

Next ==
  \/ \E d \in Devices: Verify(d)
  \/ \E d \in Devices: Activate(d)
  \/ \E from, to \in Devices: Handover(from, to)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ hubs \subseteq Devices
  /\ verified \subseteq Devices

SingleHub ==
  Cardinality(hubs) <= 1

HandoverRequiresVerified ==
  hubs \subseteq verified
====
