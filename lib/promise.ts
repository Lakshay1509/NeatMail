import OpenAI from "openai";
import { fromZonedTime } from "date-fns-tz/fromZonedTime";
import { formatInTimeZone } from "date-fns-tz";
import type { CalendarEventLite } from "@/lib/promise-calendar";
import { jevDecide } from "@/lib/jev";

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY!,
});

// A commitment must resolve to a due date no further out than this. A parse that
// lands beyond it is almost always a wrong-year mistake ("the 18th" -> next year)
// and is dropped rather than tracked.
const MAX_HORIZON_DAYS = 400;
// Below this the model isn't sure enough; a wrong track is worse than no track.
const MIN_CONFIDENCE = 0.6;

// Cost gate: pure regex, zero tokens. The LLM extractor only runs on mail that
// clears this, which is a tiny fraction of the inbox: a real "they owe me"
// promise almost always contains BOTH a first-person commitment cue AND a
// temporal cue. False positives here only cost one nano call; false negatives
// lose a promise, so the cues lean generous.

// Senders that never make personal promises: newsletters, notifications, bots.
// Anchored to the start of the local part (or after . _ + -) and requires the
// "@", so it can't misfire on substrings of real human addresses. Deliberately
// excludes support@ / news@ / updates@, since those are often human-monitored
// and do make promises ("I'll get back to you Friday").
const AUTOMATED_FROM =
  /(?:^|[._+-])(?:no-?reply|do-?not-?reply|donotreply|notifications?|mailer-?daemon|postmaster|newsletter|bounces?|marketing|alerts?|billing)@/i;

// The sender committing to send/do/deliver something for the recipient.
// Includes hedged phrasing ("I should be able to...", "I'll try to...") — a
// softened commitment is still a commitment, and dropping it at this free
// regex gate loses the promise before the LLM ever gets a look.
const COMMITMENT_CUE =
  /\b(?:i(?:['’]?m| am) going to|i['’]?ll|i will|i shall|we['’]?ll|we will|let me (?:send|share|get|forward|pull)|i can (?:send|share|get|have)|i (?:should|hope to|expect to|plan to) (?:be able to )?(?:send|share|get|have|deliver|provide)|(?:will|i['’]?ll|we['’]?ll) (?:send|share|forward|deliver|provide|revert|update|get back to you|circle back|follow up)|sending (?:it|this|that|them|the|over|you)|send (?:it|this|that|them|the)? ?over to you|get back to you|revert(?:ing)? (?:back )?to you|circle back|follow up with you|will (?:be )?(?:sent|shared|ready|delivered|provided|done|completed|forwarded)|you['’]?ll (?:have|get|receive)|(?:get|have) (?:it|this|that|them|the .{0,20}?) (?:to|for) you)\b/i;

// A deadline-ish expression. Month names only count when paired with a day
// number, so common modal words ("may") don't trip it. Duration deadlines accept
// a written quantity ("in a few days", "within an hour") EXCEPT for minutes,
// which require a digit: "in a minute" is an idiom, not a deadline, and would
// otherwise mint a promise due immediately (the nudge lead is 30 min, so any
// sub-30-minute deadline fires the moment it's tracked).
const TEMPORAL_CUE =
  /\b(?:today|tonight|tomorrow|tmrw|tmw|eod|eow|eom|eob|cob|asap|end of (?:the )?(?:day|week|month|business day)|by (?:the )?end of|this (?:week|month|afternoon|evening|morning)|next (?:week|month|business day)|(?:by |on |this |next |before )?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues|tue|wed|thurs|thu|fri|sat|sun)|(?:with)?in (?:\d+|a few|a couple of|an|a) (?:days?|weeks?|hours?|business days?)|(?:with)?in \d+ min(?:ute)?s?|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|\d{1,2}(?:st|nd|rd|th)|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec))\b/i;

// A bare clock time with no day attached ("by 2pm", "before 14:30", "by noon").
// Kept SEPARATE from TEMPORAL_CUE because it carries no date: it's enough to gate
// a candidate in (the extractor anchors it on the received/sent day), but it must
// NOT suppress the calendar lookup the way a real date does — see
// needsCalendarLookup. The 24-hour form requires an explicit "by/at/before"-style
// preposition and a colon so stray numbers ("version 2 30") can't trip it.
const CLOCK_CUE =
  /\b(?:\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)|(?:by|at|before|around|until|til{1,2})\s+\d{1,2}:\d{2}|noon|midday|midnight)\b/i;

// A deadline anchored to a named meeting/event rather than a literal date
// ("before the sprint review", "after our sync") — TEMPORAL_CUE never matches
// these, so without this cue the promise is silently dropped at the gate and
// the LLM never sees it. When this is the ONLY cue that matched (no literal
// date), the extractor resolves the date by looking at the reader's actual
// calendar — see getUpcomingEvents in extractInboundPromise/extractOutboundPromise.
const EVENT_CUE =
  /\b(?:before|after|by|ahead of|prior to|leading up to)\s+(?:the|our|next|this)\s+(?:[a-z0-9'-]+\s+){0,3}?(?:meeting|review|call|sync|session|standup|stand-up|demo|catch-?up|check-?in|1:1|one-on-one|kickoff|kick-?off|retro(?:spective)?|interview|presentation|workshop|webinar)\b/i;

/**
 * Cheap pre-filter deciding whether an incoming email is worth an LLM look.
 * Runs on the already-fetched subject/body, so it costs nothing. Only when this
 * returns true do we spend a token on {@link extractInboundPromise}.
 */
export function isPromiseCandidate(input: {
  fromEmail: string;
  subject: string;
  body: string;
}): boolean {
  if (AUTOMATED_FROM.test(input.fromEmail)) return false;
  const haystack = `${input.subject}\n${input.body}`.slice(0, 6000);
  return (
    COMMITMENT_CUE.test(haystack) &&
    (TEMPORAL_CUE.test(haystack) ||
      CLOCK_CUE.test(haystack) ||
      EVENT_CUE.test(haystack))
  );
}

// Builds the calendar-grounding block appended to the extraction prompt when a
// candidate cleared the gate ONLY via EVENT_CUE (no literal date present).
// Deliberately asks the model to match by title/attendees/timing rather than
// exact wording — a user's phrasing ("our meeting") rarely matches the actual
// calendar title verbatim ("EOD meeting with Alice"), so a hard string/embedding
// similarity threshold would under-match; the model's semantic judgment doesn't.
function buildCalendarContextBlock(
  events: CalendarEventLite[],
  tz: string,
): string {
  const lines = events.map((e) => {
    const label = formatInTimeZone(
      new Date(e.start),
      tz,
      "EEE, MMM d yyyy 'at' HH:mm",
    );
    const attendeesText = e.attendees?.length
      ? ` (attendees: ${e.attendees.slice(0, 5).join(", ")})`
      : "";
    return `- "${e.title}" — ${label}${attendeesText}`;
  });

  return `\n\nThis deadline references a meeting/event by name rather than a literal date. Below are the reader's upcoming calendar events (next ~2 months) — match the referenced event using its title, attendees, and timing, NOT exact wording (a calendar title rarely matches the email's phrasing verbatim — e.g. "our meeting" could be a calendar event titled "EOD meeting with Alice"; use judgment). If you find a plausible match, use ITS date/time as dueLocal and set hasTime=true. If nothing in the list plausibly matches, set hasPromise=false rather than guessing.

Upcoming calendar events:
${lines.join("\n")}`;
}

/**
 * Decides whether a gated-in candidate needs calendar grounding: true only
 * when EVENT_CUE matched but TEMPORAL_CUE did not (a literal date always wins
 * — no need to spend a calendar API call resolving it). CLOCK_CUE deliberately
 * does NOT count as a date here: "before our sync at 2pm" still needs the
 * calendar to learn WHICH day the sync is on.
 */
function needsCalendarLookup(subject: string, body: string): boolean {
  const haystack = `${subject}\n${body}`.slice(0, 6000);
  return !TEMPORAL_CUE.test(haystack) && EVENT_CUE.test(haystack);
}

// Below this Jev probability we skip the nano extraction entirely. On 12
// labeled emails, "no" scored <=0.29 and "yes" >=0.96; set under the middle
// since nano's own hasPromise + MIN_CONFIDENCE still filter what gets through.
// ponytail: tuned on synthetic mail, re-pick from real logged probabilities.
const PROMISE_GATE = 0.5;

/**
 * Jev yes/no on whether the email's SENDER commits to a dated deliverable at
 * all. The same question serves both directions: inbound the sender is the
 * contact, outbound it's the user. Spares the nano call and any calendar
 * lookup on regex false positives. Fails open so a Jev outage never drops a
 * promise.
 */
async function senderMakesDatedCommitment(
  subject: string,
  body: string,
): Promise<boolean> {
  try {
    const { commits } = await jevDecide(
      { subject, body: body.slice(0, 6000) },
      {
        commits: {
          type: "noul",
          instructions:
            "Does the SENDER of this email commit to send, deliver, share, or do something for the recipient by a specific deadline?",
          criteria: {
            true: "The sender promises a concrete deliverable with a deadline (a date, day, time, or a named upcoming meeting/event).",
            false:
              "No such promise: a vague intention with no deadline, marketing 'launching soon' copy, a question or request aimed at the recipient, or pleasantries with no concrete deliverable.",
          },
        },
      },
    );
    console.log(`[promise] jev commits=${commits.noul}`);
    return commits.noul >= PROMISE_GATE;
  } catch (err) {
    console.error("[promise] jev gate failed, extracting anyway:", err);
    return true;
  }
}

// Extraction: one gpt-6-luna call, only on gated candidates. The model turns
// natural language into a local wall-clock date; code turns that into a UTC
// instant against the user's timezone (mirrors the calendar providers).

export interface ExtractedPromise {
  /** What the sender committed to deliver, as a short phrase. */
  item: string;
  /** Absolute UTC instant the commitment is due (stored as-is). */
  dueAt: Date;
  confidence: number;
}

export async function extractInboundPromise(input: {
  subject: string;
  body: string;
  fromEmail: string;
  receivedDate: Date;
  userTimezone: string;
  /** Lazy — only invoked when the gate matched EVENT_CUE with no literal date. */
  getUpcomingEvents?: () => Promise<CalendarEventLite[]>;
}): Promise<ExtractedPromise | null> {
  if (!(await senderMakesDatedCommitment(input.subject, input.body))) return null;

  const tz = input.userTimezone || "UTC";
  // Anchor relative dates ("tomorrow", "Friday") on when the mail actually
  // arrived, expressed in the recipient's own timezone.
  const receivedLabel = formatInTimeZone(
    input.receivedDate,
    tz,
    "EEEE, MMMM d, yyyy 'at' HH:mm",
  );

  let calendarBlock = "";
  if (
    input.getUpcomingEvents &&
    needsCalendarLookup(input.subject, input.body)
  ) {
    try {
      const events = await input.getUpcomingEvents();
      if (events.length > 0) {
        calendarBlock = buildCalendarContextBlock(events, tz);
      }
    } catch (err) {
      console.error("[extractInboundPromise] calendar lookup failed:", err);
    }
  }

  const systemMessage =
    "You extract delivery commitments made TO the reader from an email they received. Output only the requested JSON.";

  const userMessage = `The reader received the email below. Extract a commitment the SENDER made to send, deliver, share, or do something FOR the reader by a specific deadline ("they owe me" promises).

Only count a promise where the SENDER is the one who will deliver. Do NOT count:
- things the READER promised to do
- vague intentions with no deadline ("I'll be in touch sometime")
- marketing/product "launching soon" copy
- questions or requests aimed at the reader

Resolve relative dates against the received time: ${receivedLabel} (timezone ${tz}).
- Return "dueLocal" as a local wall-clock time in that timezone, format "YYYY-MM-DD" (date only) or "YYYY-MM-DDTHH:mm" (with an explicit clock time). Do NOT include a timezone offset.
- If only a day is given (e.g. "by Friday", "the 18th"), return date only and set hasTime=false.
- If only a clock time is given with no day (e.g. "by 2pm", "by noon", "before 14:30"), it means that time on the anchor date above — return the full "YYYY-MM-DDTHH:mm" and set hasTime=true.
- A part of the day IS a clock time, so return it as one with hasTime=true, never as a bare date: morning / "first thing" = 09:00, afternoon = 15:00, evening / "tonight" = 21:00. (Plain "end of day" / EOD / COB / EOB is the exception — return it as a bare date.)
- Treat the work week as Monday-Friday: "end of week"/"by end of week"/"this week" means the coming Friday, and "next week" starts the following Monday. Common abbreviations: EOD/COB/EOB mean the end of that business day, EOW the coming Friday, EOM the last day of the month.
- "item" is a short noun phrase for what's owed (e.g. "the design deck", "the signed contract").
- confidence 0-1: how sure you are this is a real dated commitment by the sender.
- If there is no such promise, set hasPromise=false and leave other fields empty.
${calendarBlock}

From: ${input.fromEmail}
Subject: ${input.subject}

Body:
${input.body.slice(0, 6000)}`;

  let rawContent = "";
  try {
    const completion = await openai.chat.completions.create({
      model: "gpt-6-luna",
      max_completion_tokens: 1500, // reasoning counts against this; billed only for what is used
      reasoning_effort: "low",
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "InboundPromise",
          strict: true,
          schema: {
            type: "object",
            properties: {
              hasPromise: {
                type: "boolean",
                description:
                  "True only if the sender committed to deliver something for the reader by a deadline.",
              },
              item: {
                type: "string",
                description:
                  "Short noun phrase for what the sender owes. Empty when hasPromise is false.",
              },
              dueLocal: {
                type: "string",
                description:
                  "Local wall-clock due time, 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:mm', no timezone offset. Empty when hasPromise is false.",
              },
              hasTime: {
                type: "boolean",
                description: "True if an explicit clock time was stated.",
              },
              confidence: {
                type: "number",
                description: "0-1 confidence this is a real dated commitment.",
              },
            },
            required: ["hasPromise", "item", "dueLocal", "hasTime", "confidence"],
            additionalProperties: false,
          },
        },
      },
      messages: [
        { role: "system", content: systemMessage },
        { role: "user", content: userMessage },
      ],
    });
    rawContent = completion.choices?.[0]?.message?.content ?? "";
    // empty usually means reasoning ate the budget (finish_reason "length"), not "no promise"
    if (!rawContent) console.warn("[extractInboundPromise] empty reply, finish_reason:", completion.choices?.[0]?.finish_reason);
  } catch (err) {
    console.error("[extractInboundPromise] OpenAI call failed:", err);
    return null;
  }

  if (!rawContent) return null;

  let parsed: {
    hasPromise?: boolean;
    item?: string;
    dueLocal?: string;
    hasTime?: boolean;
    confidence?: number;
  };
  try {
    parsed = JSON.parse(rawContent);
  } catch (err) {
    console.error(
      "[extractInboundPromise] JSON parse failed. Raw:",
      rawContent,
      err,
    );
    return null;
  }

  if (!parsed.hasPromise) return null;

  const item = (parsed.item ?? "").trim().slice(0, 300);
  const confidence = typeof parsed.confidence === "number" ? parsed.confidence : 0;
  if (!item || confidence < MIN_CONFIDENCE) return null;

  // Normalize the model's local wall-clock date to a strict, zero-padded string
  // before converting to a UTC instant. Tolerates non-padded month/day/hour
  // (e.g. "2026-7-8", "...T9:30") and ignores any trailing offset the model
  // added despite instructions, so a valid promise isn't lost to formatting.
  const m = (parsed.dueLocal ?? "")
    .trim()
    .match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  const [, yy, mo, dd, hh, mi, ss] = m;
  const datePart = `${yy}-${mo.padStart(2, "0")}-${dd.padStart(2, "0")}`;
  const local =
    hh !== undefined
      ? `${datePart}T${hh.padStart(2, "0")}:${mi}:${(ss ?? "00").padStart(2, "0")}`
      : `${datePart}T23:59:59`; // date only -> end of that day in the user's tz

  const dueAt = fromZonedTime(local, tz);
  if (isNaN(dueAt.getTime())) return null;

  // Drop deadlines already past when the mail arrived (mis-parse), or absurdly
  // far out (wrong-year parse).
  const deltaMs = dueAt.getTime() - input.receivedDate.getTime();
  if (deltaMs <= 0) return null;
  if (deltaMs > MAX_HORIZON_DAYS * 86_400_000) return null;

  return { item, dueAt, confidence };
}

// How far before an OUTBOUND deadline ("I owe them") we surface the reminder.
// The user asked for "usually 30 minutes before"; a per-promise delayed job is
// scheduled at due_at - this (see the sent-mail workers).
export const NUDGE_LEAD_MS = 30 * 60 * 1000;

// Floor for the delay, used ONLY when there is no lead time left to schedule —
// the deadline is already past at send time ("by EOD" mailed at 18:30) or lands
// inside the 30-minute lead window. Firing at delay 0 would email the user a
// reminder seconds after they wrote the promise; this gives them a grace period
// to just do the thing first, and the job is cancelled the moment they send.
export const MIN_NUDGE_DELAY_MS = 30 * 60 * 1000;

/**
 * When to fire the nudge for an outbound promise: NUDGE_LEAD_MS before the
 * deadline, or — when that moment has already passed — MIN_NUDGE_DELAY_MS from
 * now. Never 0, so a promise made after its own deadline still gets a usable
 * reminder instead of an instant one.
 */
export function promiseNudgeDelayMs(dueAt: Date, nowMs = Date.now()): number {
  const lead = dueAt.getTime() - NUDGE_LEAD_MS - nowMs;
  return lead > 0 ? lead : MIN_NUDGE_DELAY_MS;
}

/**
 * Outbound counterpart of {@link isPromiseCandidate}. The mail was SENT by the
 * user, so there is no untrusted sender to screen (no AUTOMATED_FROM gate) — a
 * real "I owe them" promise still needs a first-person commitment cue plus some
 * deadline cue, which the shared regexes already capture. The deadline half must
 * accept the same three shapes as inbound: a literal date, a bare clock time, or
 * a named meeting resolved off the calendar. (EVENT_CUE was previously missing
 * here, which made the calendar-grounding path in extractOutboundPromise
 * unreachable — needsCalendarLookup requires !TEMPORAL_CUE, so a gate demanding
 * TEMPORAL_CUE could never satisfy it.)
 */
export function isOutboundPromiseCandidate(input: {
  subject: string;
  body: string;
}): boolean {
  const haystack = `${input.subject}\n${input.body}`.slice(0, 6000);
  return (
    COMMITMENT_CUE.test(haystack) &&
    (TEMPORAL_CUE.test(haystack) ||
      CLOCK_CUE.test(haystack) ||
      EVENT_CUE.test(haystack))
  );
}

// A date-only OUTBOUND deadline ("by Friday", "by end of day") carries no clock
// time. Anchor it to the end of the business day rather than midnight: the nudge
// fires ~30 min before, so end-of-business lands the reminder at ~16:30 — while
// there's still a workday left to act — instead of ~23:29. (Inbound is unaffected:
// it keeps its own 23:59:59 sentinel and its sweep fires AFTER due, so it can give
// the promiser the whole day before nagging.)
const OUTBOUND_END_OF_BUSINESS_HOUR = 17; // 5pm local, in the user's timezone

// Shared local-wall-clock → UTC normalization for OUTBOUND promises, tolerant of
// non-padded month/day/hour and any stray offset the model added. Anchors "date
// only" to end of the business day (above). Returns null on an unparseable or
// absurdly-far-out (wrong-year) result.
//
// A deadline that is ALREADY PAST at send time is kept, not dropped, as long as it
// still falls on the send day in the user's timezone — mailing "I'll get this to
// you by EOD" at 18:30, or "by 2pm" at 15:00, is a real commitment that used to
// vanish silently precisely because there was no "30 min before" left to schedule.
// The sent-mail workers give those a short grace instead (MIN_NUDGE_DELAY_MS).
// A deadline landing on an EARLIER day is still dropped: that's a mis-parse
// (wrong month, wrong year), not a late promise.
function resolveDueAt(
  dueLocal: string,
  tz: string,
  anchorMs: number,
): Date | null {
  const m = (dueLocal ?? "")
    .trim()
    .match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  const [, yy, mo, dd, hh, mi, ss] = m;
  const datePart = `${yy}-${mo.padStart(2, "0")}-${dd.padStart(2, "0")}`;
  const local =
    hh !== undefined
      ? `${datePart}T${hh.padStart(2, "0")}:${mi}:${(ss ?? "00").padStart(2, "0")}`
      : `${datePart}T${String(OUTBOUND_END_OF_BUSINESS_HOUR).padStart(2, "0")}:00:00`;

  const dueAt = fromZonedTime(local, tz);
  if (isNaN(dueAt.getTime())) return null;
  const deltaMs = dueAt.getTime() - anchorMs;
  if (deltaMs > MAX_HORIZON_DAYS * 86_400_000) return null;
  if (deltaMs <= 0) {
    const sendDay = formatInTimeZone(new Date(anchorMs), tz, "yyyy-MM-dd");
    if (sendDay !== datePart) return null;
  }
  return dueAt;
}

/**
 * Extraction for OUTBOUND promises ("I owe them"): a commitment the user made in
 * an email they SENT to deliver something for the recipient by a deadline.
 * Mirrors {@link extractInboundPromise} with an inverted prompt; the model turns
 * natural language into a local wall-clock date, code turns that into a UTC
 * instant against the user's timezone.
 */
export async function extractOutboundPromise(input: {
  subject: string;
  body: string;
  toEmail: string;
  sentDate: Date;
  userTimezone: string;
  /** Lazy — only invoked when the gate matched EVENT_CUE with no literal date. */
  getUpcomingEvents?: () => Promise<CalendarEventLite[]>;
}): Promise<ExtractedPromise | null> {
  if (!(await senderMakesDatedCommitment(input.subject, input.body))) return null;

  const tz = input.userTimezone || "UTC";
  // Anchor relative dates ("tomorrow", "Friday") on when the mail was sent,
  // expressed in the user's own timezone.
  const sentLabel = formatInTimeZone(
    input.sentDate,
    tz,
    "EEEE, MMMM d, yyyy 'at' HH:mm",
  );

  let calendarBlock = "";
  if (
    input.getUpcomingEvents &&
    needsCalendarLookup(input.subject, input.body)
  ) {
    try {
      const events = await input.getUpcomingEvents();
      if (events.length > 0) {
        calendarBlock = buildCalendarContextBlock(events, tz);
      }
    } catch (err) {
      console.error("[extractOutboundPromise] calendar lookup failed:", err);
    }
  }

  const systemMessage =
    "You extract delivery commitments the SENDER made in an email they SENT. Output only the requested JSON.";

  const userMessage = `The user SENT the email below to a recipient. Extract a commitment the SENDER (the user — "I"/"we") made to send, deliver, share, or do something FOR the recipient by a specific deadline ("I owe them" promises).

Only count a promise where the SENDER is the one who will deliver. Do NOT count:
- things the RECIPIENT was asked to do
- vague intentions with no deadline ("I'll be in touch sometime")
- questions or requests aimed at the recipient
- pleasantries or acknowledgements with no concrete deliverable

Resolve relative dates against the sent time: ${sentLabel} (timezone ${tz}).
- Return "dueLocal" as a local wall-clock time in that timezone, format "YYYY-MM-DD" (date only) or "YYYY-MM-DDTHH:mm" (with an explicit clock time). Do NOT include a timezone offset.
- If only a day is given (e.g. "by Friday", "the 18th"), return date only and set hasTime=false.
- If only a clock time is given with no day (e.g. "by 2pm", "by noon", "before 14:30"), it means that time on the anchor date above — return the full "YYYY-MM-DDTHH:mm" and set hasTime=true.
- A part of the day IS a clock time, so return it as one with hasTime=true, never as a bare date: morning / "first thing" = 09:00, afternoon = 15:00, evening / "tonight" = 21:00. (Plain "end of day" / EOD / COB / EOB is the exception — return it as a bare date.)
- Treat the work week as Monday-Friday: "end of week"/"by end of week"/"this week" means the coming Friday, and "next week" starts the following Monday. Common abbreviations: EOD/COB/EOB mean the end of that business day, EOW the coming Friday, EOM the last day of the month.
- "item" is a short noun phrase for what the sender owes (e.g. "the design deck", "the signed contract").
- confidence 0-1: how sure you are this is a real dated commitment by the sender.
- If there is no such promise, set hasPromise=false and leave other fields empty.
${calendarBlock}

To: ${input.toEmail}
Subject: ${input.subject}

Body:
${input.body.slice(0, 6000)}`;

  let rawContent = "";
  try {
    const completion = await openai.chat.completions.create({
      model: "gpt-6-luna",
      max_completion_tokens: 1500, // reasoning counts against this; billed only for what is used
      reasoning_effort: "low",
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "OutboundPromise",
          strict: true,
          schema: {
            type: "object",
            properties: {
              hasPromise: {
                type: "boolean",
                description:
                  "True only if the sender committed to deliver something for the recipient by a deadline.",
              },
              item: {
                type: "string",
                description:
                  "Short noun phrase for what the sender owes. Empty when hasPromise is false.",
              },
              dueLocal: {
                type: "string",
                description:
                  "Local wall-clock due time, 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:mm', no timezone offset. Empty when hasPromise is false.",
              },
              hasTime: {
                type: "boolean",
                description: "True if an explicit clock time was stated.",
              },
              confidence: {
                type: "number",
                description: "0-1 confidence this is a real dated commitment.",
              },
            },
            required: ["hasPromise", "item", "dueLocal", "hasTime", "confidence"],
            additionalProperties: false,
          },
        },
      },
      messages: [
        { role: "system", content: systemMessage },
        { role: "user", content: userMessage },
      ],
    });
    rawContent = completion.choices?.[0]?.message?.content ?? "";
    // empty usually means reasoning ate the budget (finish_reason "length"), not "no promise"
    if (!rawContent) console.warn("[extractOutboundPromise] empty reply, finish_reason:", completion.choices?.[0]?.finish_reason);
  } catch (err) {
    console.error("[extractOutboundPromise] OpenAI call failed:", err);
    return null;
  }

  if (!rawContent) return null;

  let parsed: {
    hasPromise?: boolean;
    item?: string;
    dueLocal?: string;
    hasTime?: boolean;
    confidence?: number;
  };
  try {
    parsed = JSON.parse(rawContent);
  } catch (err) {
    console.error(
      "[extractOutboundPromise] JSON parse failed. Raw:",
      rawContent,
      err,
    );
    return null;
  }

  if (!parsed.hasPromise) return null;

  const item = (parsed.item ?? "").trim().slice(0, 300);
  const confidence = typeof parsed.confidence === "number" ? parsed.confidence : 0;
  if (!item || confidence < MIN_CONFIDENCE) return null;

  const dueAt = resolveDueAt(parsed.dueLocal ?? "", tz, input.sentDate.getTime());
  if (!dueAt) return null;

  return { item, dueAt, confidence };
}

/**
 * Draft body for an OUTBOUND promise coming due: the email that DELIVERS what the
 * user committed to send. Framed as "here's the thing you owed", so the user just
 * reviews (and attaches, if it's a file) and hits send.
 */
export async function generateOutboundPromiseDraft(request: {
  subject: string;
  item: string;
  to: string;
  dueLabel: string;
}): Promise<string> {
  const prompt = `You previously told the recipient you would send or deliver something by a deadline that is almost here, and you're about to follow through. Draft the email that delivers it: a short, friendly message (2-4 lines) that hands over the promised item or clearly says it's attached/enclosed. Keep it warm and natural. If the item is a file or document you can't actually produce, write it so the user only has to attach it and send.

What you owe: ${request.item}
Original subject: ${request.subject}
Deadline: ${request.dueLabel}

Write only the email body — no subject line, greeting, or sign-off. Just 2-4 natural lines.`;

  const completion = await openai.chat.completions.create({
    model: "gpt-6-luna",
    messages: [
      {
        role: "system",
        content:
          "You write short, friendly, professional emails that deliver on a commitment. Output only the message body — no subject, greeting, or sign-off.",
      },
      { role: "user", content: prompt },
    ],
    reasoning_effort: "low",
    max_completion_tokens: 500,
  });

  return completion.choices[0]?.message?.content?.trim() ?? "";
}

/**
 * Nudge body for an overdue inbound promise. Mirrors generateFollowUpMessage
 * (lib/sent-followup.ts) but framed as "you said you'd send X, and it's overdue"
 * rather than "I haven't heard back".
 */
export async function generatePromiseNudge(request: {
  subject: string;
  item: string;
  to: string;
  dueLabel: string;
}): Promise<string> {
  const prompt = `The person below committed to send or deliver something to the reader by a deadline that has now passed, and it hasn't arrived. Write a short, friendly nudge (2-3 lines) checking in on it. Keep it warm and polite, not pushy or accusatory. Reference what they owed and that the date has passed.

They owe: ${request.item}
Original subject: ${request.subject}
Deadline (now passed): ${request.dueLabel}

Write only the follow-up message body — no subject line, greeting, or sign-off. Just 2-3 natural lines.`;

  const completion = await openai.chat.completions.create({
    model: "gpt-6-luna",
    messages: [
      {
        role: "system",
        content:
          "You write short, friendly, professional nudges for overdue commitments. Output only the message body — no subject, greeting, or sign-off.",
      },
      { role: "user", content: prompt },
    ],
    reasoning_effort: "low",
    max_completion_tokens: 500,
  });

  return completion.choices[0]?.message?.content?.trim() ?? "";
}
