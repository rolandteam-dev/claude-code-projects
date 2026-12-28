/**
 * Minimal Follow Up Boss API client for the Battr audit.
 *
 * Auth matches the site's lead intake (src/app/api/lead/route.ts): HTTP Basic
 * with the API key as the username and an empty password.
 *
 * Written defensively on purpose. FUB names its collection keys inconsistently
 * ("people", "textmessages", "smartlists"), so `collection()` finds the array
 * rather than trusting a guessed key, and pagination follows FUB's `nextLink`
 * cursor — offset paging is rejected past the first page.
 */

/** Overridable so the self-test can point the real client at a local fixture server. */
const BASE = process.env.FUB_API_BASE || "https://api.followupboss.com/v1";
const SYSTEM = "TheRolandTeamLeadSweep";

/** FUB allows bursts but throttles hard; this keeps us well under the ceiling. */
const PAGE_SIZE = 100;
const MAX_RETRIES = 5;
/**
 * Guard against a server that always hands back a cursor. Sized well past the
 * real database; hitting it is treated as an error, never a silent stop.
 */
const MAX_PAGES = 5000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Pull the array out of a FUB response without depending on the key's name. */
function collection(payload) {
  if (Array.isArray(payload)) return payload;
  for (const [key, value] of Object.entries(payload ?? {})) {
    if (key !== "_metadata" && Array.isArray(value)) return value;
  }
  return [];
}

export class FubClient {
  constructor(apiKey, { dry = true, log = console.error } = {}) {
    if (!apiKey) throw new Error("FUB_API_KEY is required.");
    this.auth = `Basic ${Buffer.from(`${apiKey}:`).toString("base64")}`;
    this.dry = dry;
    this.log = log;
    this.reads = 0;
    this.writes = 0;
  }

  /**
   * `target` is either a path ("/people") or an absolute URL — FUB's pagination
   * cursor comes back as a full nextLink, and it is followed verbatim.
   */
  async request(method, target, { query, body } = {}) {
    const url = new URL(target.startsWith("http") ? target : `${BASE}${target}`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }

    const isWrite = method !== "GET";
    if (isWrite && this.dry) {
      this.log(`  [dry] ${method} ${url.pathname}${url.search} ${body ? JSON.stringify(body).slice(0, 160) : ""}`);
      return { dry: true };
    }

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      const res = await fetch(url, {
        method,
        headers: {
          Authorization: this.auth,
          "Content-Type": "application/json",
          "X-System": SYSTEM,
        },
        body: body ? JSON.stringify(body) : undefined,
      });

      // Throttled or a transient server error — back off and retry.
      if (res.status === 429 || res.status >= 500) {
        if (attempt === MAX_RETRIES) {
          throw new Error(`FUB ${method} ${target} failed after ${MAX_RETRIES} retries (${res.status})`);
        }
        const retryAfter = Number(res.headers.get("Retry-After"));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2 ** attempt * 500;
        this.log(`  ${res.status} from ${target}, retrying in ${Math.round(waitMs / 1000)}s`);
        await sleep(waitMs);
        continue;
      }

      if (!res.ok) {
        const detail = (await res.text()).slice(0, 300);
        throw new Error(`FUB ${method} ${target} → ${res.status}: ${detail}`);
      }

      if (isWrite) this.writes++;
      else this.reads++;
      return res.status === 204 ? {} : res.json();
    }
  }

  /**
   * Walk every page of a collection endpoint and return the flattened rows.
   *
   * Follows FUB's `_metadata.nextLink` cursor. Offset paging is NOT used: FUB
   * rejects it past the first page with
   * `400 Deep pagination disabled, use 'nextLink' url`.
   */
  async paginate(path, query = {}, { max = Infinity } = {}) {
    const rows = [];
    let cursor = null;
    let reportedTotal = null;
    let exhausted = false;

    for (let page = 0; page < MAX_PAGES; page++) {
      const payload = cursor
        ? await this.request("GET", cursor)
        : await this.request("GET", path, { query: { ...query, limit: PAGE_SIZE } });

      if (reportedTotal === null && Number.isFinite(payload?._metadata?.total)) {
        reportedTotal = payload._metadata.total;
      }

      rows.push(...collection(payload));
      if (rows.length >= max) return rows.slice(0, max);

      const next = payload?._metadata?.nextLink ?? payload?._metadata?.next;
      if (!next || typeof next !== "string") {
        exhausted = true;
        break;
      }
      cursor = next;
    }

    // Silent truncation is the dangerous failure here: a short read looks like a
    // small database, and an audit over a fraction of the leads still produces a
    // confident-looking report. Refuse instead.
    if (!exhausted) {
      throw new Error(
        `FUB GET ${path} hit the ${MAX_PAGES}-page cap at ${rows.length} rows without exhausting the collection. ` +
          `Raise MAX_PAGES or narrow the query — do not trust a truncated audit.`
      );
    }
    if (Number.isFinite(reportedTotal) && rows.length < reportedTotal) {
      this.log(`  WARNING: ${path} returned ${rows.length} of ${reportedTotal} reported rows`);
    }

    return rows;
  }

  // ------------------------------------------------------------------- reads

  users() {
    return this.paginate("/users");
  }

  ponds() {
    return this.paginate("/ponds");
  }

  smartLists() {
    return this.paginate("/smartLists");
  }

  /**
   * The agent roster by team. Battr's sweep rule excludes leads whose OWNER is
   * on the "Battr Paused" team, and team membership lives here rather than on
   * the person record — which is why reading it off the lead found nobody.
   */
  teams() {
    return this.paginate("/teams");
  }

  stages() {
    return this.paginate("/stages");
  }

  customFields() {
    return this.paginate("/customFields");
  }

  /**
   * Open (not completed) tasks due on or after `dueFromYmd` (YYYY-MM-DD), every
   * agent, one bulk read. FUB filters on `dueStart`; the caller passes the day
   * BEFORE the audit day and judges the exact Pacific due day itself, because a
   * timed task's `dueDateTime` is UTC and FUB's own filter is not documented as
   * Pacific. See commitments.mjs. Read-only.
   */
  openTasksDueFrom(dueFromYmd) {
    return this.paginate("/tasks", { isCompleted: false, dueStart: dueFromYmd });
  }

  /**
   * Appointments whose start falls in [startIso, endIso], every calendar, one
   * bulk read. Confirmed live on 10 Dec 2026: FUB honours `start` + `end`
   * together (38 upcoming, and none of the upcoming ones in the latest 800 by
   * creation were missing from it); `start` alone does not filter usefully.
   * Read-only.
   */
  appointmentsBetween(startIso, endIso) {
    return this.paginate("/appointments", { start: startIso, end: endIso });
  }

  /**
   * The audit population. `smartListId` reproduces Battr's audit list exactly
   * when available; without it we fall back to every non-trashed person and let
   * the exclusion rules do the filtering.
   */
  /**
   * `fields: "allFields"` is load-bearing, and its absence cost a week.
   *
   * Follow Up Boss returns a DEFAULT field set from /v1/people, and custom
   * fields are not in it. inspect-fub-fields reported "custom fields on the
   * person: none" across a 40-person sample and that was read as "these pond
   * leads have never been nudged" — a reasonable story that happened to be
   * wrong. The field was never absent from the record; it was absent from the
   * response, on every record, because we never asked for it.
   *
   * It only became visible when the warn-first interlock moved into the rules
   * on 16 Sep. From that night the neglected tier needed
   * `customBattrAtRiskSince`, nobody had it, and the run reported
   * **0 neglected** while looking healthier than the 392 it replaced.
   *
   * Asking for everything rather than naming the fields we use is deliberate:
   * an explicit list silently drops whatever someone forgets to add to it, and
   * that is the same failure again one field further along.
   */
  people({ smartListId } = {}, { max = Infinity } = {}) {
    return this.paginate(
      "/people",
      { smartListId, includeTrash: false, sort: "id", fields: "allFields" },
      { max }
    );
  }

  /**
   * Communication activity since `sinceIso`, pulled in bulk rather than per
   * lead. Three endpoints, one pass each — this is what keeps an ~880-lead
   * audit inside a few dozen API calls instead of a few thousand.
   */
  async activity(sinceIso) {
    // Calls and texts. Email is excluded by policy, not by limitation: mass
    // email in FUB is a single click, so counting it would let one blast mark
    // an entire database as worked.
    //
    // A channel FUB will not serve in bulk is reported as UNAVAILABLE rather
    // than thrown or quietly skipped. Skipping is the dangerous option: without
    // texts, every lead an agent has only ever texted reads as never contacted,
    // and the sweep would take those leads off the agent who actually worked
    // them. The caller refuses to sweep on an incomplete touch index.
    const unavailable = [];

    const channel = async (name, path) => {
      try {
        return await this.paginate(path, { createdAfter: sinceIso });
      } catch (err) {
        // A 400 here means FUB requires a per-record filter — it is a shape
        // problem with the endpoint, not a transient failure, so retrying or
        // failing the run both waste the read we already paid for.
        if (/→ 400:/.test(err.message)) {
          unavailable.push({ channel: name, reason: err.message.split("→ 400:")[1]?.trim() ?? err.message });
          this.log(`  ${name}: NOT available in bulk — ${err.message}`);
          return [];
        }
        throw err;
      }
    };

    const [calls, texts] = await Promise.all([channel("calls", "/calls"), channel("texts", "/textMessages")]);
    return { calls, texts, emails: [], unavailable };
  }

  /**
   * How many people are in a collection, without paging through it.
   *
   * FUB reports the size in `_metadata.total` on the first page, so one call
   * with `limit=1` gives an exact count for a 26,000-lead pond as cheaply as
   * for a twelve-lead one. That is what makes probing every smart list in a
   * single run affordable.
   *
   * Deliberately NOT derived by counting rows: a capped read returns the cap
   * and looks like a small list, which is the same silent-truncation failure
   * `paginate` refuses.
   */
  async countPeople({ smartListId, pondId } = {}) {
    const payload = await this.request("GET", "/people", {
      query: { smartListId, assignedPondId: pondId, includeTrash: false, limit: 1 },
    });
    const total = payload?._metadata?.total;
    if (!Number.isFinite(total)) {
      const scope = smartListId ? ` for smartListId=${smartListId}` : pondId ? ` for pondId=${pondId}` : "";
      throw new Error(`FUB /people returned no _metadata.total${scope}`);
    }
    return total;
  }

  /**
   * The email thread for ONE lead since `sinceIso`.
   *
   * FUB refuses `/v1/emails` in bulk, which is why the daily activity pull
   * carries no email at all — but a single person's thread is served fine.
   * Used to backfill the touch clock and the "waiting on a call back" check.
   * The sweep does not read it: an email reply does not spare a lead (Mike, 17 Dec 2026).
   * `createdAfter` is sent, but this endpoint has ignored that filter in practice,
   * so callers must not treat every returned row as inside the window.
   */
  emailsForPerson(personId, sinceIso) {
    return this.paginate("/emails", { personId, createdAfter: sinceIso });
  }

  /**
   * The text-message thread for ONE lead since `sinceIso`.
   *
   * `/v1/textMessages` refuses a bulk read with the same 400 as `/v1/emails`
   * ("personId, threadId, phone ... must be specified"), but serves a single
   * person's thread. The audit uses this to backfill texts for the handful of
   * leads an action would touch, rather than leaving the whole touch index
   * incomplete because the bulk endpoint does not exist.
   */
  textsForPerson(personId, sinceIso) {
    return this.paginate("/textMessages", { personId, createdAfter: sinceIso });
  }

  // ------------------------------------------------------------------ writes

  note(personId, body, subject = "LeadSweep audit") {
    return this.request("POST", "/notes", {
      body: { personId, subject, body, isHtml: false },
    });
  }

  deleteNote(noteId) {
    return this.request("DELETE", `/notes/${noteId}`);
  }

  /** Reassign a person. Passing a pond clears the individual agent assignment. */
  assign(personId, { userId = null, pondId = null, fields = {} } = {}) {
    return this.request("PUT", `/people/${personId}`, {
      body: { assignedUserId: userId, assignedPondId: pondId, ...fields },
    });
  }

  updateFields(personId, fields) {
    return this.request("PUT", `/people/${personId}`, { body: fields });
  }

  addTag(personId, tags) {
    return this.request("PUT", `/people/${personId}`, { body: { tags } });
  }
}

export { collection };
