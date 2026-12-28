# Battr's at-risk rules — written down

Battr was cancelled; its last run was **9 Oct 2026**. This is what it did, as exactly as we
know it, so the audit can be held to it. Each line says **how we know**:

- **Confirmed** — read off Battr's own rule screens (3 Sep and 23 Sep 2026), its exclusions
  page, or its nightly emails.
- **Inferred** — reconstructed by reconciling our counts with Battr's nightly numbers. Right
  to the best of the evidence; not read off a screen.
- **Unknown** — we could not tell.

The audit runs these rules by default (`rules.profile: "battr"`). The extra stage rules Mike
asked for on 17 Nov 2026 are defined but switched off (`rules.profile: "extended"`).
Appointment Set (list 1160) and the two blank-timeframe lists (1163, 1165) join the
combined list as extra members without turning that profile on. See §8b and §8f.
The single source of truth is `scripts/battr/lists.mjs`; `npm run battr:test` pins it.

## 1. Who is audited

The **⭐️ Team Leads (Nudges & Sweeps)** list pools six member lists. A lead is audited only if
it is in one of them, is not in a pond, and survives the exclusions in §3.

| Member list (id) | Stage | Other condition |
| --- | --- | --- |
| 🌶️ Hot Leads (1144) | Lead, Attempted Contact | created **under 10 days** ago; no `Import` tag |
| 🌤️ Warm Back Up (1104) | Lead, Attempted Contact | created **over 10 days** ago |
| 🔥 Weekly Nurture (1106) | Nurture, Spoke with Customer | timeframe 0-3 months |
| 😎 Bi-Weekly Nurture (1107) | Nurture, Spoke with Customer | timeframe 3-6 months |
| 🌱 Monthly Nurture (1108) | Nurture, Spoke with Customer | timeframe 6-12 months |
| 👀 Quarterly Nurture (1109) | Nurture, Spoke with Customer | timeframe 12+ months |

*Confirmed* (names, ids and the six-list membership from the rule screens; the id-to-name pairing
was never stated, which cannot change any classification). Every other stage — Appointment Set,
Met with Customer, Showing Homes, Submitting Offers, Listing Agreement, Active Listing, Under
Contract, Closed, Sphere, Trash, Bad Number, and so on — is **not audited** by these six lists: Battr had a
report-only list for the live stages ("Current & Upcoming Clients") that measured them and
acted on nothing. Battr's "CLEAN UP" list (1145, 15 / 30 days) still **reports** Nurture and
Spoke with Customer with a blank timeframe and never sweeps. Team Agent blank-timeframe
sweeps are ours (§8f): Nurture 30 / 33 and Spoke with Customer 7 / 10. `"No Plans"` is not
a blank timeframe and stays excluded. Company-provided leads in those stages, or in Nurture /
Spoke with Customer with no timeframe, **assigned to an SOI agent** stay on §8e, not §8f.

## 2. At risk and neglected — days since the last agent touch

| List | At risk when quiet **more than** | Neglected (sweepable) when quiet more than, **and** already warned |
| --- | ---: | ---: |
| Hot Leads | 2 days | 4 days |
| Warm Back Up | 10 days | 13 days |
| Weekly Nurture | 10 days | 13 days |
| Bi-Weekly Nurture | 16 days | 19 days |
| Monthly Nurture | 33 days | 36 days |
| Quarterly Nurture | 93 days | 96 days |

*Confirmed* for the thresholds and for the warn-first rule ("Last Communication Days Ago > N
**and** At Risk Notified Date is not empty"). "More than N days" means more than N whole
days have passed, measured as of the 7 PM Pacific run the night belongs to, even when
GitHub starts it at 1 AM.

## 3. Who is excluded

- **Lead source** in Battr's "never swept" bucket: SOI, Sphere, Past Client, Referral, Barrett
  Financial Referral, Import, Imported, Open House (and Signs / Ylopo), FSBO, Expireds, Redx,
  Mojo, Mojo FSBO, ileads-Purchase, speculo_buyer, Lender, Commercial, Recruiting,
  `<unspecified>`, and every source beginning with "Schneider". *Confirmed* (Battr's "Lead Sources
  With Battr Action Exclusions" page, 23 Sep). A source nobody has classified is **excluded**
  until someone does.
- **Agent** on the *Battr Paused* team (today: Mike), and any lead assigned to Mike. *Confirmed.*
- **Lead already in a pond.** *Confirmed.*
- **`my +plus leads` and `Steve Hawks`**: Battr excluded them; the team chose to audit them.
  This is the one deliberate difference and it is labelled in the report.

Unsubscribed, NOCONTACT, NOTEXT and "Already has an Agent" tags are **not** exclusions in
Battr's list rules, and not here. (They only appear in the old "simple" mode, which does not run.)

**DNC sweeps (Mike, 30 Nov 2026 — ours, not Battr's).** A lead tagged as on a Do Not Call
registry (`DNC REGISTERED`, `Y_DNC_REGISTRY_TRUE`, `DNC_Registered_Phone`, `DNC`) is swept
into **Missed Opportunities**, not Money Time or Shark Tank. The Grokbot does not call out
of that pond. DNC tags stay on the lead. Same warning, grace, nightly caps (30 per run,
10 per agent, 25 per pond) and most-overdue-first order as every other sweep. Warning
emails name Missed Opportunities as the destination. This replaces the 28 Nov "one call
a month, never swept" exemption. `rules.dncSweepsToPond` / `rules.dncSweepPond` (set
`dncSweepsToPond` to false to restore the exemption). The tag list stays on
`rules.dncSweepExemption`.

## 3a. Where leads can move, and when

- **Nudge** (the note, the stamp, the agent email): every day, once per lead (the stamp stops a repeat).
- **Sweep**: Tuesday to Friday only, never Monday; at least 3 days after the stamp (2 for Hot Leads);
  to **Money Time** if the lead is 10 days old or newer, otherwise **Shark Tank**.
  *Confirmed* ("Pond Assignments" rule set, 23 Sep; sweep days from 33 nights of history).
  The 3-day (2 for Hot Leads) gap is enforced in code from 28 Nov 2026
  (`rules.minDaysWarnedBeforeSweep`); before that only the stamp's existence was checked.
  The agent email names each *way overdue* lead's actual first sweep night — the later of
  the warning-plus-grace date and the sweep start date, rolled forward to the next
  Tuesday–Friday — not the launch date itself, unless that is genuinely when the lead can move.
- **How many a night (ours, Mike, 28 Nov 2026)**: sweeps are a batch, not a breaker. When more
  leads are sweepable than the nightly number (50), the most overdue go first and the rest wait
  for the next sweep night; nothing is frozen. The other caps still apply: 10 per agent, 25 per
  pond, 30 per run — so until `maxSweepsPerRun` is raised, at most **30** move in one run. Before
  the sweep start date the report shows this as a *preview of the first sweep night*.
- **A hold does not consume a batch slot (17 Dec 2026).** The 30, the 10 per agent, and the 25
  per pond count leads that **actually move**. A lead held at sweep time — pond missing, pond
  already full, a failed write, or a gate re-checked in the sweep loop (exempt agent, protected
  source, never warned, warning grace, DNC exemption, report-only tag) — does not consume a batch slot.
  The next eligible lead in the queue fills it. Upcoming tasks and appointments are held earlier,
  before this queue is built, so they never enter the batch either. An email reply is not a hold.
- **SOI agents go first, only on the opening nights (ours, Mike, 30 Nov 2026).** Through
  **4 Dec 2026** (`rules.prioritizeSoiSweepsUntil`, inclusive of that audit day), sweepable
  leads owned by the ten SOI agents — Angel Angelov, Nicole Miller, Kate Frihse, Liza Rivera,
  Lynda Hwang, Susette Hein, Karen Lakes, Jamie Zahorobsky, Tamika Rutledge, Tamyra Roberts —
  are taken first, most overdue first within that group, then everyone else most overdue first.
  The point is to clear the current SOI neglected backlog (most of those agents aren't logging
  in). After 4 Dec the order reverts to most overdue first across everyone; set the date to
  `null` to drop the override immediately. Nudges are not reordered. Caps, DNC routing to Missed Opportunities,
  warning grace, and the sweep start date are unchanged. The nightly report's sweep preview
  says that SOI leads go first and how many of tonight's batch are SOI-owned. Team Agents
  (Nik Sharapov, Kenny Chung, Jason Shawver, Patty Cierley, Misty Sumner, Eric Graham,
  Martine Goldberg, Sylvia Landa, Quetza Adame, Anthony Ma, Shantele Marcum) stay on ordinary
  priority throughout.

## 4. What counts as the agent touching a lead

This is the rule that decides at-risk, and it is the one the first live night got wrong.

| Activity | Counts? | How we know |
| --- | --- | --- |
| Outbound call | Yes | Confirmed |
| Outbound text | Yes | Confirmed |
| A call or text **from the lead** (a reply) | Yes — it resets the clock | Inferred (inbound-counts, tested against Battr nights) |
| A 0-second "inbound" call row from an AI calling system (Speculo/Remi failed live transfer) | **No** — not the lead calling | Ours, 28 Nov 2026 |
| Email the agent wrote by hand | Yes | Confirmed (Battr's playbook) |
| Automated / batch / action-plan email | **No** | Confirmed (Battr's playbook; Mike's decision, pinned) |
| A reply email from the lead | Yes, on the touch clock only | Inferred. It does not spare a sweep (Mike, 17 Dec 2026). |
| FUB's own last-email date (`lastSentEmail`, `lastEmail`) | Yes | Inferred |
| `Ylopo_Reactivated` lead with a recent Ylopo inbox message | Yes | Inferred (explained 6 of 9 unexplained leads) |
| A text sent to a `Zillow Connected` lead (FUB relays it through Zillow: no text row exists, only `lastSentInboxAppMessage` on the person; ignored if sent within 2 hours of the lead arriving). Equivalent to a phone call: resets nudges and sweeps, and clears a waiting-on-a-call-back listing. | Yes | Ours, 28–29 Nov 2026 (lead #100081). FUB cannot say who sent it, so an automated Zillow message also counts (Mike, 29 Nov 2026) |
| Automated text from the Grokbot texting mechanism (`externalLabel` `Twilio / Grok` or `systemName` `RolandTeamGrokTexting`) | **No** — the lead stays eligible for nudges and sweeps | Ours, 29 Nov 2026. The n8n/Twilio workflow is not live yet; the rule is ready for when it is. Inbound texts are never excluded. |
| A stage or timeframe change | Yes (any direction) | **Unknown in part**: Battr appears not to count backward moves or moves into Nurture; we count them all. Open decision. |

**An email reply does not spare a sweep (Mike, 17 Dec 2026).** "Emails do not count" means a received
email is not a sweep hold and does not consume a batch slot. The old check looked up the lead's
email thread at sweep time and spared them for "lead replied by email", including replies from
months earlier, because Follow Up Boss ignored the date filter on `/emails`. That check is gone.
A reply that falls **inside the list's touch window** can still reset the at-risk clock (the row
above, and FUB's `lastEmail` / `lastSentEmail` dates). Once the lead is neglected, email does not
hold the sweep. Calls and texts from the lead still reset the clock. "Waiting on a call back"
still reads emails and stays report-only.

Texts and emails cannot be read in bulk from Follow Up Boss, so the audit finds the at-risk
**candidates** from the bulk data (calls, stage changes, FUB's email dates) and then reads each
candidate's **texts and emails person by person**. A lead with an agent text, email or call
inside the window drops off. A lead whose history cannot be read is **held and listed as
unverified** — never read as "no contact".

**How far back history is read (Mike, 29 Nov 2026).** Calls, and then texts and emails person
by person, are pulled for the last **150 days** (`rules.activityLookbackDays`). That is longer
than the longest list window (Quarterly Nurture / Sphere, 93/96 days) and leaves margin around
a 90-day contact cadence — everyone in the database should be contacted every three to four
months at minimum. A shorter window made older contacts invisible, so a lead last worked just
outside it could be reported as never contacted, or with an inflated quiet stretch.

### "Waiting on a call back" (report and agent email only, never swept)

A lead whose last contact was **inbound** (it called, texted or emailed in) and got no call, text
or hand-written email back within 2 days. Since 28 Nov 2026 each such lead's texts and emails are
read person by person before it is listed (the bulk data has calls only), an inbound call someone
on the team answered (longer than 0 seconds) counts as answered, and FUB email rows are read by
their `status` ("Sent" / "Received"), since they carry no direction field. An email with a template,
action plan, campaign, or a `campaignOrigin` other than `FUB/Beacon` is automated and never counts.
A Zillow text (see above) counts as a reply, the same as a phone call. A Grokbot automated text does not.

## 5. How to read the nightly count against Battr's

Battr's last recorded night is **7 Oct 2026: 14 at risk** (`battr-logs/comparison.csv`). There is no
newer Battr number. The report prints our verified count next to that one, says how old it is, and
lists **every lead we flag with the exact rule that fired**, so each can be checked against this page.
The population also drifts (805 leads audited on 7 Oct, about 960 on 16 Nov), so "within a few
leads" is a comparison of proportions as much as counts: Battr flagged about 1.7% of the audited
leads.

## 6. What is NOT in Battr's rules (and is off)

Defined in `scripts/battr/lists.mjs`, switched on only by `rules.profile = "extended"`:
Lead/Attempted over 10 days at **5 / 8**; Met with Customer **5 / 8**, Showing Homes **3 / 6**;
Submitting Offers **2 / never** (Met with Customer onward are nudge-and-escalate since 10 Dec — see §8);
NOCONTACT leads moved to Missed Opportunities. Nothing there is deleted; it waits for the parity
check to pass. Appointment Set is live at 4 / 7 without this profile (§8b). Blank-timeframe
Nurture **30 / 33** and Spoke with Customer **7 / 10** are live for Team Agents without this
profile (§8f). Switching the profile to `extended` is separate from §8e, which already sweeps
SOI agents' company-provided no-timeframe and live-stage leads on the battr profile.

## 7. A warning is only good for the stretch of silence it was issued in

The `Battr At Risk Since` stamp is never cleared. The audit therefore counts it only if the
agent has not touched the lead since the stamp's audit (7 PM PT on the stamp date). A lead that
was warned, worked, and later goes quiet again is warned again before it can be swept
(`warningIsCurrent` in `scripts/battr/contact.mjs`). Added 25 Nov 2026 (Mike), before sweeping starts.

## 8. Mike's rules of 10 Dec 2026 — upcoming tasks and appointments, and live-stage clients

These are **Mike's** rules (10 Dec 2026), not Battr's. Settings live in `scripts/battr/rules.mjs`.

### 8a. A future or today task or appointment holds the lead (`holdOnUpcomingCommitment`)

> "if there's a future appt or pending task we can use that and not sweep or nudge. but it needs
> to be a future task/appt or dated for today... any overdue tasks and appts do not count"

Before anything is done with an at-risk or neglected lead, on **every** list (the six team lists,
Appointment Set, and the live-stage clients below), the run reads Follow Up Boss in bulk:

- **open tasks** (`GET /v1/tasks?isCompleted=false&dueStart=…`) due on the audit day or later, and
- **appointments** (`GET /v1/appointments?start=…&end=…`) starting on the audit day or later; the
  lead is whoever is on the invite as a person (`invitees[].personId`).

"Today" is the audit day in Pacific time. A timed task counts on the Pacific day of its
`dueDateTime`, otherwise its `dueDate`. Such a lead is **held**: not nudged, not swept, not
escalated, and listed in the report ("Held: upcoming task or appointment") with the date. An
**overdue** open task, a **past** appointment, a **completed** task or a **cancelled** appointment
does not hold. If either read fails, **every** lead the night would have acted on is held, and the
report says so — nothing is acted on a guess. Code: `scripts/battr/commitments.mjs`.

### 8b. Appointment Set is swept like the team lists (`appointmentSetSweeps`, on)

At risk (nudge) after **more than 4** quiet days; neglected after **more than 7** and already
warned — then the normal sweep rules: Tue–Fri, warning grace, the nightly / per-agent / per-pond
caps, and the normal pond routing (Money Time / Shark Tank by lead age, DNC to Missed
Opportunities). It joins the combined list as member list 1160 from `liveStageActionsStartOn`.
Set the switch to `false` to make Appointment Set nudge-only (never swept) on the same clock.
`appointmentSetEscalates` (default **off**) also puts neglected Appointment Set leads on the
escalation digest.

### 8c. Live-stage clients: nudge, then escalate — never swept (`escalationStages`)

This is the rule for **Team Agents** and anyone who is not one of the ten SOI agents.
Company-provided leads in these stages assigned to an SOI agent are nudged and swept
instead (§8e). Closed stays report-only for both.

| Stage | At risk (agent nudged) | Escalated (and already warned) |
| --- | --- | --- |
| Met with Customer | > 5 days | > 8 days |
| Showing Homes | > 3 days | > 6 days |
| Submitting Offers | > 2 days | > 5 days (our +3; it had no neglected tier) |
| Listing Agreement | > 10 days | > 13 days |
| Active Listing | > 10 days | > 13 days |
| Under Contract | > 10 days | > 13 days |

At risk: the assigned agent gets a note on the lead ("This client is going quiet…", no pond
warning) and a line in their nightly email. Escalated: the lead goes on **one nightly digest to
`escalateTo`** (Robby Mendoza, FUB user 111; his email is read from FUB at run time), grouped by
stage, with every stage's count and the **50** most overdue leads (`maxEscalationDigestRows`);
the agent's email lists it under "Clients past the follow-up line" and says it is never moved to
a pond. These leads are **never swept**. **Closed** is not on the list: it stays report-only, as
does the report-only "📖 Current & Upcoming Clients" (10 / 13) list, unchanged.

Flood control: live-stage nudges have their own nightly batch (`maxLiveStageNudgesPerNight`, 25,
most overdue first), so a backlog of stale stages cannot trip the team-list nudge ceiling or crowd
those nudges out; the **10-per-agent** limit is shared with the team-list nudges. A lead reaches
the digest only after it has been warned, so the backlog reaches Robby gradually.

### 8d. Start date (`liveStageActionsStartOn`, default **2026-12-12**)

Nothing in 8b–8c acts before this Pacific audit day: until then the report shows a preview and no
live-stage lead is nudged, swept or escalated. Change the date (or set `null`) to move it. The
upcoming task / appointment hold (8a) applies from the first run. §8e is not gated on this date.

### 8e. SOI agents only: no-timeframe and live stages are swept (`soiNoTimeframe`, `soiLiveStages`)

Company-provided leads **assigned to an SOI agent** — Angel Angelov, Nicole Miller, Kate Frihse,
Liza Rivera, Lynda Hwang, Susette Hein, Karen Lakes, Jamie Zahorobsky, Tamika Rutledge, Tamyra
Roberts (`rules.soiAgents`). A relationship source (SOI, Sphere, Past Client, Referral, and the
rest of the never-swept bucket) is still excluded. Team Agents are not on these clocks.

| Population | At risk (agent nudged) | Neglected (sweepable, and already warned) |
| --- | --- | --- |
| Nurture or Spoke with Customer, timeframe blank or `No Plans` | > 30 days | > 33 days |
| `B - Warm 3-6 Months`, `Renter - future buyer` — any timeframe | > 30 days | > 33 days |
| Met with Customer, Showing Homes, Submitting Offers, Listing Agreement, Active Listing, Under Contract | > 7 days | > 10 days |

`B - Warm 3-6 Months` and `Renter - future buyer` are on the same 30/33 clock as no-timeframe
Nurture and Spoke. They are matched on the stage name alone, so a timeframe does not keep
them off the clock.

**Not on either clock, for SOI agents or anyone else:** `Sphere`, `Commercial`, `Referred Out`,
`Bad Number`, `Recruiting`, and `Closed`. None of those stages is nudged or swept by this rule.
`Sphere` stays on the report-only "💛 Sphere & Past Clients" list. `Commercial` and `Recruiting`
also stay in the never-swept **source** bucket when that is how the lead is tagged.
Appointment Set is unchanged (swept with the team lists at 4 / 7).
A Nurture or Spoke lead that **has** a timeframe stays on that timeframe's list for every agent,
SOI included. A Team Agent's lead in `B - Warm 3-6 Months` or `Renter - future buyer` is
unchanged: these clocks do not apply to them. Team Agent blank-timeframe Nurture / Spoke
is §8f, not this block. `"No Plans"` on a Team Agent is still not audited.

After the neglected line, the safety rules that are not caps still apply: the warn-first stamp,
the 3-day warning grace, an upcoming task or appointment holds the lead, Tuesday–Friday only,
DNC-tagged leads go to **Missed Opportunities**, and everyone else goes to Money Time or Shark
Tank by lead age. These leads are not escalated to Robby Mendoza.

**One-time cleanup, active through 2026-12-26** (`rules.soiCleanupUntil`, that Pacific audit
day included). This is a single pass to get the neglected SOI company leads back into a pond,
not a standing rule. On **2026-12-27** the cleanup classifies nobody: no more SOI nudges and
no more SOI sweeps from these clocks. `BATTR_SOI_CLEANUP_UNTIL` overrides the date for one
run; set `soiCleanupUntil` to `null` to turn it off immediately.

That window covers a warning on Dec 17 or 18, the 3-day grace, and the Tuesday–Friday sweep
nights of Dec 22–25. A warning issued after Dec 22 cannot finish its grace on a sweep night
before the cleanup turns off.

**While it is on, the whole eligible set moves in one run.** About 476 no-timeframe leads
would sit over `maxNudgeBacklog` (400) and freeze every team nudge if they joined that queue.
They do not join it, and they do not use the team caps:

- Every SOI lead that is at risk and not yet warned is warned in the same run. There is no
  25-a-night batch, no 50-a-night batch, and no 10-per-agent cap on this cleanup. Team-list
  nudges and team live-stage nudges keep those caps, and this cleanup does not spend them.
- Once the warning stamp is at least 3 days old, every SOI lead past its neglected line is
  swept on that Tuesday–Friday. The 30-a-night, 10-per-agent, and 25-per-pond caps do not
  apply, and these sweeps are not counted against the team sweep budget.
- The agent email lists every one of those leads. It does not cut the list off.

Team Agents keep the existing nudge batches, the 10-per-agent cap, the 30-a-night sweep cap,
the 25-per-pond cap, and live-stage escalation to Robby Mendoza.

### 8f. Team Agents: blank-timeframe Nurture and Spoke with Customer (`blankTimeframeSweeps`, on)

Mike approved these two lists for Team Agents. They join the combined list as extra members,
the same way Appointment Set joined in §8b — `rules.profile` stays `"battr"`, and the rest of
the 17 Nov `"extended"` set stays off. Set `blankTimeframeSweeps` to `false` to take them off.

| List | Who | At risk (nudge) | Neglected (sweep, and already warned) |
| --- | --- | --- | --- |
| 🕳️ Nurture — no timeframe (1163) | Nurture, timeframe blank | > 30 days | > 33 days |
| 🗣️ Spoke with Customer — no timeframe (1165) | Spoke with Customer, timeframe blank | > 7 days | > 10 days |

`"No Plans"` (timeframe id 5) is a timeframe, not a blank, so it is on neither list.
A Nurture or Spoke lead that **has** a real timeframe stays on that timeframe's list.
SOI-owned blank or `"No Plans"` leads are not classified on 1163 / 1165; they stay on §8e
while that cleanup is on, and are not given these Team Agent clocks after it ends.

The report-only CLEAN UP list (1145) is unchanged: it still counts blank-timeframe Nurture
and Spoke with Customer and never sweeps. Adding 1145 to the combined list would still be
wrong.

After the neglected line the Team Agent safeguards still apply: the warn-first stamp
(`customBattrAtRiskSince`), the 3-day warning grace, an upcoming task or appointment holds
the lead, Tuesday–Friday only, DNC-tagged leads go to **Missed Opportunities** (pond 11)
and everyone else to Shark Tank (pond 20) or Money Time by lead age, the 150-day lookback,
and the nightly caps (30 a night, 10 per agent, 25 per pond). Blank-timeframe nudges have
their own batch (`maxNoTimeframeNudgesPerRun`, 150) so a backlog of never-warned leads
cannot trip `maxNudgeBacklog` or crowd the 50-a-night team-list nudges; the 10-per-agent
limit is shared. Sweeps share the team batch.
