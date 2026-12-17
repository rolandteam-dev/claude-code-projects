# YouTube relocation landing page

The page for the pinned YouTube video `YmimHsVtOIo`. It replaces
`https://therolandteam.com/moving-to-las-vegas-relocation-guide`, whose form
created every lead with Follow Up Boss source `TheRolandTeam.com`. This form
creates the lead with source `YouTube` at the start. Follow Up Boss will not
change a source after the person exists.

## URL

Production, and the link to pin:

`https://app.therolandteam.com/youtube/moving-to-las-vegas?utm_source=youtube&utm_medium=video&v=YmimHsVtOIo`

The path also works on any host this deployment serves (a Vercel preview, or
localhost). On `app.therolandteam.com` the middleware allowlists `/youtube`.
API routes are not host-gated.

After a saved lead, the same "Your Las Vegas guides" email that
guide.therolandteam.com sends goes out through Resend (`RESEND_API_KEY`).
The YouTube send names app.therolandteam.com in "You asked for these guides at".
The footer has no street address.
Set `GUIDE_EMAIL_ENABLED` to `"false"` to switch that email off. A mail
failure does not fail the signup. The thank-you page says the guides are on
the way to the inbox and links each guide (read online and PDF) plus the
combined PDF. It also links to `www.therolandteam.com/homes`, `/contact`,
and `/home-value`.

## What the lead looks like

`POST /api/youtube/lead` calls the same `sendFubLead` helper as the agent
forms (`FUB_API_KEY`, `X-System`, `X-System-Key`).

| Field | Value |
| --- | --- |
| source | `YouTube` |
| type | `Registration` |
| tags | `Relocation Guide`, `YouTube` |
| assignee | none, so the website lead flow routes it |
| pageUrl and person.sourceUrl | the page URL, including the UTM query |
| campaign | the UTM values, with `content` set to the video id |
| message | timeline, where they are moving from, the video link, the UTM line, the page |

`?v=` overrides the video. With no `v`, the note uses `YmimHsVtOIo`. A
timeline that is not one of the dropdown values is dropped. The honeypot
field `company` returns success and writes nothing. Consent is required.

No new environment variables. The route sends only when `FUB_API_KEY` is
set, and it returns an error to the visitor when the CRM write fails, so a
thank-you is not shown for a lead that was not saved.

## What to change in YouTube

Replace the pinned link and the description link that still point at the
AgentLoft guide. Use the URL above. Leave `guide.therolandteam.com` on the
other videos that offer both PDF guides.
