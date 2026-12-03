// Presentation helpers shared by the event form, the event history page and
// the cards/detail dialog both portals render. Kept in one place so a partner
// link or a gift label renders identically everywhere.

import { formatPersonName } from "@/lib/format";
import type { Translate } from "@/lib/i18n";
import type { AppEvent } from "@/lib/api";

/**
 * The gift categories offered by the event creator. Several can be picked at
 * once; they are stored in `events.gifts_awards` as a comma-separated list of
 * the lowercase values ("money, gadget"). `formatGift` turns the stored text
 * back into readable labels for the teacher detail page.
 */
export const GIFT_OPTIONS = [
  { value: "money", label: "Money" },
  { value: "certfaction", label: "Certification" },
  { value: "gadget", label: "Gadget" },
  { value: "other", label: "Other" },
] as const;

/** Splits the stored comma-separated `gifts_awards` text into trimmed values. */
export function splitGifts(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Readable labels for the stored gift values; unknown/legacy text is shown as-is. */
export function formatGift(value: string): string {
  if (!value) return "";
  return splitGifts(value)
    .map(
      (part) =>
        GIFT_OPTIONS.find((option) => option.value === part.toLowerCase())
          ?.label ?? part,
    )
    .join(", ");
}

/** A partner entry is a link; anything else is treated as plain text. */
export function asLink(value: string): string | null {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && url.hostname ? value : null;
  } catch {
    return null;
  }
}

/**
 * Formats a yyyy-mm-dd date for display. A bare date string is parsed as UTC
 * midnight by `new Date()`, which renders as the *previous* day in a
 * negative-offset timezone, so the parts are built into a local date instead.
 */
export function formatDay(value: string, locale?: string): string {
  if (!value) return "—";
  const [y, m, d] = value.split("-").map(Number);
  if (!y || !m || !d) return value;
  return new Date(y, m - 1, d).toLocaleDateString(locale);
}

/**
 * One 24h "HH:mm" clock value rendered in the given locale. Passing no locale
 * keeps the browser default, which is what the non-i18n screens expect.
 */
function formatClock(hours: string, minutes: string, locale?: string): string {
  const date = new Date();
  date.setHours(Number(hours), Number(minutes), 0, 0);
  return date.toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Formats the stored `event_time` text.
 *
 * The operator form keeps a start and an end time (plus the timezone) in the
 * one text column, as `"09:00 - 17:00 (Africa/Casablanca)"`. Legacy rows hold a
 * single `"HH:mm"`. Both are read here, so the history table and the teacher
 * detail page render the window instead of "Invalid Date".
 */
export function formatTime(value: string, locale?: string): string {
  if (!value) return "—";
  const match = value.match(
    /(\d{1,2}):(\d{2})(?:\s*[-–]\s*(\d{1,2}):(\d{2}))?/,
  );
  if (!match) return value;
  const start = formatClock(match[1], match[2], locale);
  if (!match[3] || !match[4]) return start;
  return `${start} – ${formatClock(match[3], match[4], locale)}`;
}

/** Splits the stored `event_time` text back into the form's three fields. */
export function parseEventTime(value: string): {
  startTime: string;
  endTime: string;
  timezone: string;
} {
  const timezone = value.match(/\(([^)]+)\)\s*$/)?.[1]?.trim() ?? "";
  const match = value.match(
    /(\d{1,2}):(\d{2})(?:\s*[-–]\s*(\d{1,2}):(\d{2}))?/,
  );
  const pad = (part: string) => part.padStart(2, "0");
  return {
    startTime: match ? `${pad(match[1])}:${match[2]}` : "",
    endTime: match?.[3] && match[4] ? `${pad(match[3])}:${match[4]}` : "",
    timezone,
  };
}

/**
 * Joins the form's start/end/timezone into the single `event_time` text column.
 * `"09:00"` alone stays a bare clock value so older readers keep working.
 */
export function composeEventTime(
  startTime: string,
  endTime: string,
  timezone: string,
): string {
  if (!startTime) return "";
  const range = endTime ? `${startTime} - ${endTime}` : startTime;
  return timezone ? `${range} (${timezone})` : range;
}

/** "start – end", collapsing to a single day when both are the same. */
export function formatDateRange(
  startsOn: string,
  endsOn: string,
  locale?: string,
): string {
  const start = formatDay(startsOn, locale);
  if (!endsOn || endsOn === startsOn) return start;
  return `${start} – ${formatDay(endsOn, locale)}`;
}

/**
 * `events.type` is free text with no CHECK, so the known creator options get a
 * dictionary key while anything else keeps its stored shape.
 */
const EVENT_TYPE_KEYS: Record<string, string> = {
  event: "Event",
  workshop: "Workshop",
  hackathon: "Hackathon",
  talks: "Talks",
  publication: "Publication",
  "new training": "New Training",
  certification: "Certification",
};

/** Localized label for a stored event type ("talks" → "Conférence"). */
export function eventTypeLabel(
  type: string | null | undefined,
  translate: Translate,
): string {
  const raw = (type ?? "").trim();
  if (!raw) return "";
  const known = EVENT_TYPE_KEYS[raw.toLowerCase()];
  if (known) return translate(known);
  // Only re-case values stored fully lower/upper case, so a custom type such
  // as "AI Summit" keeps its acronym instead of becoming "Ai Summit".
  const uniformCase = raw === raw.toLowerCase() || raw === raw.toUpperCase();
  return uniformCase ? formatPersonName(raw) : raw;
}

/** Localized reward labels ("money, gadget" → "Argent, Gadget"). */
export function giftLabel(value: string, translate: Translate): string {
  return splitGifts(value)
    .map((part) => {
      const option = GIFT_OPTIONS.find(
        (entry) => entry.value === part.toLowerCase(),
      );
      return translate(option?.label ?? part);
    })
    .join(", ");
}

/** Partner names, falling back to the bare link for legacy rows. */
export function partnerNames(event: AppEvent): string {
  return (event.partners ?? [])
    .map((partner) => partner.name?.trim() || partner.link?.trim())
    .filter(Boolean)
    .join(", ");
}
