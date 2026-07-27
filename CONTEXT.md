# Slopline

Slopline receives private bug reports, investigates them against configured source code, and publishes evidence-backed issues for developer verification.

## Language

**Project**:
The stable, operator-identified report-routing destination that binds one Source Repository, one Issue Repository, and one or more Intake Secrets.
_Avoid_: Repository target, repository configuration

**Source Repository**:
The GitHub repository whose code is investigated for exactly one Project.
_Avoid_: Main repository, read repository

**Issue Repository**:
The GitHub repository whose issue history is searched and where investigation results are published for exactly one Project.
_Avoid_: Write repository, issue-only repository

**Unified Project**:
A Project whose Source Repository and Issue Repository are the same GitHub repository.
_Avoid_: Single-repository project

**Intake Secret**:
A shared credential embedded in a Reporting Client that both identifies one Project and admits reports for it. Each secret identifies exactly one Project, while a Project may accept multiple secrets during rotation; it provides coarse client admission, not reporter identity, and may be extracted from a distributed client.
_Avoid_: App secret, reporter secret, user credential

**Submission**:
The message sent by a Reporting Client containing an Intake Secret and one Bug Report. It exists only until the Intake Secret has identified a Project and been validated.
_Avoid_: Report payload, authenticated report

**Accepted Report**:
A Bug Report that has passed admission and is permanently bound to one Project, with its Intake Secret removed.
_Avoid_: Routed report, sanitized submission

**Report ID**:
The local identifier Slopline assigns to an Accepted Report for correlation across queueing, investigation, and publication. Reporting Clients do not choose or send it.
_Avoid_: Client Report ID, event ID, issue number

**Transport Duplicate**:
A repeated delivery of the same outer or inner Nostr event, recognized before a new Report is accepted.
_Avoid_: Duplicate report, duplicate issue

**Semantic Duplicate**:
An Accepted Report that the investigator determines describes an issue already represented in the Project's Issue Repository.
_Avoid_: Transport Duplicate, retransmission

**Investigation**:
A best-effort static examination of an Accepted Report, its Project's source code, and existing issue history. It produces a triage recommendation without executing or reproducing the application.
_Avoid_: Reproduction, verification, test run

**Source Finding**:
A concise Investigation observation anchored to a regular tracked source file and, when known, a line range in the investigated commit.
_Avoid_: Artifact, attachment, suspected location

**Inbox Identity**:
The single Nostr identity addressed by Reporting Clients for all Projects managed by one Slopline process. It secures transport but does not select a Project.
_Avoid_: Project identity, repository identity

**Buzz Notification**:
A best-effort Buzz Channel Message announcing an Issue created from an Accepted Report. Failure to publish one never changes the Accepted Report's successful outcome.
_Avoid_: Buzz Report, Issue Event

**Buzz Community**:
When Buzz Notifications are enabled, the single Buzz workspace to which one Slopline process publishes them.
_Avoid_: Buzz Server, Buzz Relay

**Buzz Notification Identity**:
The process-wide Nostr identity that authors Buzz Notifications. It is configured independently from the Inbox Identity; using the same underlying private key requires explicit operator configuration.
_Avoid_: Buzz Key, Notification Key, Signer

**Buzz Notification Channel**:
The Channel that receives Buzz Notifications. One process-wide default applies to every Project unless that Project explicitly selects another Channel in the same Buzz Community.
_Avoid_: Buzz Room, Project Channel
