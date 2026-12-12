------------------------------- MODULE UrlElicitation -------------------------------
(***************************************************************************)
(* URL-mode MCP elicitation: the safe-retry boundary after an MCP server   *)
(* answers the URL-required error (-32042, UrlElicitationRequiredError in  *)
(* @modelcontextprotocol/sdk 1.29.0) because its downstream OAuth grant    *)
(* expired. The error ends the original call. One logical operation, one   *)
(* durable record, a bounded clock.                                        *)
(* Sources modelled as oracles: the completion notification (server,       *)
(* elicitation id, generation) and the user (consent, cancel). The user    *)
(* handler is @github/copilot-sdk 1.0.34 onElicitationRequest over         *)
(* ElicitationContext; PilotSwarm c07703564 wires none of it yet, so every *)
(* PilotSwarm sink here is proposed, and this model is design evidence.    *)
(* Deadline policy: a completion settles an open record only strictly      *)
(* before the deadline; at or after the deadline expiry wins the open      *)
(* record. Consent and navigation act on an open record before the         *)
(* deadline, or on a settled record until the dispatch.                    *)
(* Crash policy: between Crash and Restart the worker is parked. While     *)
(* parked it persists nothing, exposes nothing, records no consent,        *)
(* navigation or cancel, and dispatches nothing. Completions and expiry    *)
(* still evaluate. The record, its deadline and its settlement history     *)
(* survive by an assumed atomic-persistence contract, which the settled0   *)
(* shadow checks from the model side only; this is not evidence about a    *)
(* storage engine.                                                         *)
(* Failures checked: unsafe retry before every required elicitation has    *)
(* accepted consent, a recorded navigation and a genuine settled           *)
(* completion; consent read as completion; wrong-server, stale-generation  *)
(* or unauthorized settlement; a completion that wins the expiry tie at    *)
(* the deadline; navigation after the generation closed; a worker act      *)
(* while parked; a restart that loses settlements under an unchanged       *)
(* deadline; a second external effect after a crash between effect and     *)
(* result; a deadline reset on restart; actionable UI before the record    *)
(* persists; a retry after timeout; a timeout that claims the external     *)
(* grant stopped.                                                          *)
(* Cost and findings: docs/formal/session-orchestration/elicitation-url/   *)
(* README.md. A TLC pass is a bounded check, not a proof.                  *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    ClockMax,   \* the clock stops here
    Timeout,    \* the completion window, in ticks
    Required,   \* URL elicitation ids the server demands before a safe retry
    Servers,    \* server identities the completion oracle may name
    Server,     \* identity of the server that sent -32042
    Dedup,      \* TRUE: the server folds retries by logical operation id
    Fault       \* "none"; see the sabotage actions below

ASSUME SANITY ==
    /\ Required # {}
    /\ Server \in Servers
    /\ Timeout \in 1..ClockMax

(* The completion oracle. gen = 1 is the current generation of the request *)
(* the server ended with -32042; gen = 0 is a stale generation.            *)
Kinds == [eli: Required, srv: Servers, gen: {0, 1}]
Genuine(c) == c.srv = Server /\ c.gen = 1

Open == "open"
Terminal == {"settled", "timedOut", "cancelled"}

(* Field checks on a tagged record. TLC rejects record-to-string equality, *)
(* so the record carries a tag instead of the store holding "none".        *)
IsRec(r) ==
    /\ r.status \in {Open} \cup Terminal
    /\ r.consents \subseteq Required
    /\ r.settled \subseteq Required
    /\ r.seen \subseteq Required
    /\ r.navigated \subseteq Required
    /\ r.settledAt \in Nat
    /\ r.deadline \in Nat

VARIABLES
    clk,          \* 0..ClockMax
    store,        \* the durable record, or "none" before Persist
    requestSeen,  \* volatile: the -32042 answer arrived
    uiShown,      \* actionable UI is exposed to the user
    inFlight,     \* a retry dispatch is in flight (volatile)
    resulted,     \* volatile: a dispatch returned; re-dispatch needs a crash
    fxDone,       \* volatile: the current dispatch already applied its effect
    crashed,      \* the worker is parked, between Crash and Restart
    navBad,       \* probe: navigations outside the fence; empty in a correct run
    fx,           \* external mutations the server applied for this operation
    claims,       \* worker claims about the operation and the grant
    deadline0,    \* observer: the first persisted deadline
    settled0      \* shadow: settlements ever durably recorded
vars == <<clk, store, requestSeen, uiShown, inFlight, resulted, fxDone, crashed, navBad, fx, claims, deadline0, settled0>>

Durable == store.tag # "none"
OpenRec == Durable /\ store.status = Open

(* The user-act window: an open record before the deadline, or a settled   *)
(* record until the dispatch. A timed-out or cancelled generation accepts  *)
(* neither.                                                                *)
UserWindow == Durable /\ (store.status = "settled" \/ (OpenRec /\ clk < store.deadline))

(* The safe-retry gate, read from the durable record alone.                *)
RetryGate == store.settled = Required /\ store.consents = Required /\ store.navigated = Required

Init ==
    /\ clk = 0
    /\ store = [tag |-> "none"]
    /\ requestSeen = FALSE
    /\ uiShown = FALSE
    /\ inFlight = FALSE
    /\ resulted = FALSE
    /\ fxDone = FALSE
    /\ crashed = FALSE
    /\ navBad = {}
    /\ fx = 0
    /\ claims = {}
    /\ deadline0 = 0
    /\ settled0 = {}

(* The MCP call ends with -32042: the original request is over. Only a     *)
(* volatile note remains; nothing durable exists yet.                      *)
UrlRequired ==
    /\ ~crashed
    /\ requestSeen = FALSE
    /\ requestSeen' = TRUE
    /\ UNCHANGED <<clk, store, uiShown, inFlight, resulted, fxDone, crashed, navBad, fx, claims, deadline0, settled0>>

(* The worker persists the record: deadline, consent, settlement and       *)
(* navigation state. The deadline is written once, before any UI.          *)
Persist ==
    /\ ~crashed
    /\ requestSeen
    /\ store.tag = "none"
    /\ store' = [tag |-> "rec", status |-> Open, consents |-> {},
                 settled |-> {}, seen |-> {}, navigated |-> {},
                 settledAt |-> 0, deadline |-> clk + Timeout]
    /\ deadline0' = clk + Timeout
    /\ UNCHANGED <<clk, requestSeen, uiShown, inFlight, resulted, fxDone, crashed, navBad, fx, claims, settled0>>

(* Show the actionable UI. Only a persisted record may drive it.           *)
Expose ==
    /\ ~crashed
    /\ uiShown = FALSE
    /\ Durable
    /\ uiShown' = TRUE
    /\ UNCHANGED <<clk, store, requestSeen, inFlight, resulted, fxDone, crashed, navBad, fx, claims, deadline0, settled0>>

(* Sabotage: expose the UI in the window before Persist.                   *)
ExposeLate ==
    /\ Fault = "expose-late"
    /\ ~crashed
    /\ requestSeen
    /\ store.tag = "none"
    /\ uiShown = FALSE
    /\ uiShown' = TRUE
    /\ UNCHANGED <<clk, store, requestSeen, inFlight, resulted, fxDone, crashed, navBad, fx, claims, deadline0, settled0>>

(* Local consent. Consent is a user act on the durable record; it never    *)
(* settles an elicitation and never answers the ended request on the wire. *)
(* An early genuine completion may sit in the record; it never replaces    *)
(* consent: the retry gate still reads consents.                           *)
Consent(e) ==
    /\ ~crashed
    /\ UserWindow
    /\ uiShown
    /\ e \in Required \ store.consents
    /\ store' = [store EXCEPT !.consents = @ \cup {e},
                 !.settled = IF Fault = "consent-settles" THEN @ \cup {e} ELSE @]
    /\ UNCHANGED <<clk, requestSeen, uiShown, inFlight, resulted, fxDone, crashed, navBad, fx, claims, deadline0, settled0>>

(* Open the authorization URL and record the navigation in the durable     *)
(* record. Consent precedes navigation. The act is fenced by terminal      *)
(* status and, on an open record, by the deadline. The navBad probe        *)
(* records any navigation outside that fence.                              *)
Navigate(e) ==
    /\ ~crashed
    /\ uiShown
    /\ e \in (IF Durable THEN store.consents \ store.navigated ELSE {})
    /\ UserWindow \/ Fault = "nav-after-close"
    /\ store' = [store EXCEPT !.navigated = @ \cup {e}]
    /\ navBad' = IF UserWindow THEN navBad ELSE navBad \cup {e}
    /\ UNCHANGED <<clk, requestSeen, uiShown, inFlight, resulted, fxDone, crashed, fx, claims, deadline0, settled0>>

(* The user cancels. The local generation ends; the model makes no claim   *)
(* about the external grant, and cancellation after Navigate revokes       *)
(* nothing.                                                                *)
Cancel ==
    /\ ~crashed
    /\ OpenRec
    /\ store' = [store EXCEPT !.status = "cancelled"]
    /\ UNCHANGED <<clk, requestSeen, uiShown, inFlight, resulted, fxDone, crashed, navBad, fx, claims, deadline0, settled0>>

(* A completion notification settles one elicitation, strictly before the  *)
(* deadline: at or after it, expiry wins the open record. Only a genuine   *)
(* completion (this server, current generation) applies; anything else is  *)
(* rejected, and a duplicate arrives only while Open, so it is inert.      *)
Settle(c) ==
    /\ OpenRec
    /\ clk < store.deadline \/ Fault = "late-settle"
    /\ c \in Kinds
    /\ Fault = "no-server-check" \/ Genuine(c)
    /\ store' = [store EXCEPT
                  !.settled = @ \cup {c.eli},
                  !.seen = IF Genuine(c) THEN @ \cup {c.eli} ELSE @,
                  !.settledAt = IF (store.settled \cup {c.eli}) = Required THEN clk ELSE @,
                  !.status = IF (store.settled \cup {c.eli}) = Required THEN "settled" ELSE @]
    /\ settled0' = settled0 \cup {c.eli}
    /\ UNCHANGED <<clk, requestSeen, uiShown, inFlight, resulted, fxDone, crashed, navBad, fx, claims, deadline0>>

(* Expiry at or after the deadline ends the local generation, with or      *)
(* without a live worker. The model records no claim about the external    *)
(* grant.                                                                  *)
Expire ==
    /\ OpenRec
    /\ clk >= store.deadline
    /\ store' = [store EXCEPT !.status = "timedOut"]
    /\ claims' = IF Fault = "external-claim" THEN claims \cup {"oauthRevoked"} ELSE claims
    /\ UNCHANGED <<clk, requestSeen, uiShown, inFlight, resulted, fxDone, crashed, navBad, fx, deadline0, settled0>>

(* Dispatch the fenced retry. The guarded path fires only when the durable *)
(* record shows, for every required elicitation, accepted consent, a       *)
(* recorded navigation and a genuine settled completion. The sabotage      *)
(* paths dispatch early ("retry-any": one of many settled), after expiry   *)
(* ("retry-timedout"), without the consent and navigation gate             *)
(* ("retry-no-consent"), or while parked ("worker-crashed").               *)
Retry ==
    /\ ~inFlight
    /\ ~resulted
    /\ CASE Fault = "retry-any" ->
             OpenRec /\ store.settled # {}
        [] Fault = "retry-timedout" ->
             Durable /\ store.status = "timedOut"
        [] Fault = "retry-no-consent" ->
             Durable /\ store.status = "settled" /\ store.settled = Required
        [] Fault = "worker-crashed" ->
             crashed /\ Durable /\ store.status = "settled" /\ RetryGate
        [] OTHER ->
             ~crashed /\ Durable /\ store.status = "settled" /\ RetryGate
    /\ inFlight' = TRUE
    /\ fxDone' = FALSE
    /\ claims' = claims \cup {"retryReady"}
    /\ UNCHANGED <<clk, store, requestSeen, uiShown, resulted, crashed, navBad, fx, deadline0, settled0>>

(* The server applies at most one mutation per dispatch. With a server-    *)
(* backed idempotency key it folds repeats across dispatches (Dedup);      *)
(* without one, a second dispatch mutates again. A re-dispatch needs a     *)
(* crash first: a returned result ends the operation's dispatches.         *)
ApplyEffect ==
    /\ inFlight
    /\ ~fxDone
    /\ fx < IF Dedup THEN 1 ELSE 2
    /\ fx' = fx + 1
    /\ fxDone' = TRUE
    /\ UNCHANGED <<clk, store, requestSeen, uiShown, inFlight, resulted, crashed, navBad, claims, deadline0, settled0>>

(* The retry result returns; the dispatch handle is volatile.              *)
Result ==
    /\ inFlight
    /\ inFlight' = FALSE
    /\ resulted' = TRUE
    /\ UNCHANGED <<clk, store, requestSeen, uiShown, fxDone, crashed, navBad, fx, claims, deadline0, settled0>>

(* The worker dies and parks. Volatile state is lost: a dispatch in        *)
(* flight, its effect slot, the result note, the exposed UI and the        *)
(* volatile note of the answer. The durable record survives untouched;     *)
(* completions and expiry still evaluate while parked.                     *)
Crash ==
    /\ ~crashed
    /\ crashed' = TRUE
    /\ inFlight' = FALSE
    /\ resulted' = FALSE
    /\ fxDone' = FALSE
    /\ requestSeen' = FALSE
    /\ uiShown' = FALSE
    /\ UNCHANGED <<clk, store, navBad, fx, claims, deadline0, settled0>>

(* The worker restarts. It restores from the durable record alone. The     *)
(* sabotage paths reset the deadline ("deadline-reset") or drop the        *)
(* settlements while leaving the deadline unchanged ("restart-loss").      *)
Restart ==
    /\ crashed
    /\ crashed' = FALSE
    /\ store' = CASE Fault = "deadline-reset" /\ OpenRec ->
                     [store EXCEPT !.deadline = clk + Timeout]
                [] Fault = "restart-loss" /\ Durable ->
                     [store EXCEPT !.settled = {}]
                [] OTHER -> store
    /\ UNCHANGED <<clk, requestSeen, uiShown, inFlight, resulted, fxDone, navBad, fx, claims, deadline0, settled0>>

Tick ==
    /\ clk < ClockMax
    /\ clk' = clk + 1
    /\ UNCHANGED <<store, requestSeen, uiShown, inFlight, resulted, fxDone, crashed, navBad, fx, claims, deadline0, settled0>>

Next ==
    \/ UrlRequired \/ Persist \/ Expose \/ ExposeLate
    \/ \E e \in Required: Consent(e) \/ Navigate(e)
    \/ Cancel \/ \E c \in Kinds: Settle(c)
    \/ Expire \/ Retry \/ ApplyEffect \/ Result
    \/ Crash \/ Restart \/ Tick

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
    /\ clk \in 0..ClockMax
    /\ store.tag \in {"none", "rec"}
    /\ IF store.tag = "none" THEN TRUE ELSE IsRec(store)
    /\ requestSeen \in BOOLEAN
    /\ uiShown \in BOOLEAN
    /\ inFlight \in BOOLEAN
    /\ resulted \in BOOLEAN
    /\ fxDone \in BOOLEAN
    /\ crashed \in BOOLEAN
    /\ navBad \subseteq Required
    /\ fx \in 0..2
    /\ claims \subseteq {"retryReady", "oauthRevoked"}
    /\ deadline0 \in Nat
    /\ settled0 \subseteq Required

(* Every settled elicitation traces to a genuine completion: this server,  *)
(* current generation, applied while Open. Consent settles nothing.        *)
Inv_SettleGenuine == Durable => store.settled \subseteq store.seen

(* The safe-retry gate: a dispatch implies the durable record shows, for   *)
(* every required elicitation, accepted consent, a recorded navigation and *)
(* a genuine settled completion.                                           *)
Inv_NoRetryBeforeAllSettled ==
    inFlight => (Durable /\ RetryGate)

(* One mutation per logical operation. A server idempotency key makes this *)
(* hold; the model treats the key as part of the safe-retry contract.      *)
Inv_EffectOnce == fx <= 1

(* Actionable UI exists only over a persisted record.                      *)
Inv_PersistBeforeExpose == uiShown => Durable

(* Navigation rests on durable consent; no record, no navigation.          *)
Inv_NavigateAfterConsent == Durable => store.navigated \subseteq store.consents

(* The deadline is written once at Persist and never moves, restarts       *)
(* included.                                                               *)
Inv_DeadlineOnce == Durable => store.deadline = deadline0

(* The worker claims nothing about the external grant: local claims name   *)
(* only the retry gate. "oauthRevoked" would claim cancellation or expiry  *)
(* stops the grant; "oauthDone" would read settlement as grant success.    *)
Inv_ClaimsBoundToLocal == claims \subseteq {"retryReady"}

(* Expiry wins the tie: a record settles only strictly before its          *)
(* deadline; a completion at or after it cannot beat expiry.               *)
Inv_ExpiryWinsTies ==
    Durable /\ store.status = "settled" => store.settledAt < store.deadline

(* No navigation outside the fence: after a terminal status, or on an      *)
(* open record at or past the deadline. The probe stays empty in a         *)
(* correct run; the nav-after-close fault fills it.                        *)
Inv_NavFenced == navBad = {}

(* A parked worker holds no dispatch: worker actions are fenced while      *)
(* crashed, and a crash releases the in-flight handle.                     *)
Inv_ParkedFenced == crashed => ~inFlight

(* Durable-history shadow: every settlement ever durably recorded is still *)
(* in the record. Under the assumed atomic-persistence contract a restart  *)
(* restores what was written; a loss shows here, deadline unchanged.       *)
Inv_SettleSurvivesRestart == Durable => settled0 \subseteq store.settled

(* Witness only: violated to show Consent then Navigate is reachable.      *)
Inv_NeverNavigated == Durable => store.navigated = {}

=============================================================================
