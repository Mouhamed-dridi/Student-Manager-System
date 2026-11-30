// Presentation helpers shared by the course card grid and the course detail
// view, so both render a course identically (thumbnail fallback + date format).
//
// Covers are public Storage objects (cours-covers bucket, teacher uploads are
// encoded at up to 1200px / quality 0.85) served through getPublicUrl. No
// render/image transformation is requested, so the original object is always
// the source — there is no upscaled or re-compressed URL to blur the card.

import courseCoverFallback from "../assets/img/courses/course-cover-fallback.svg";

const trainingThumbnails = import.meta.glob("../assets/img/courses/*.jpg", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>;

// "Réseaux et sécurité informatique" -> reseaux-et-securite-informatique
// Apostrophes become dashes too: "Comptable d'entreprise" -> comptable-d-entreprise
function trainingSlug(training: string): string {
  return training
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/['\u2019\s]+/g, "-");
}

/**
 * Static per-training image used when a course has no uploaded thumbnail.
 * Falls back to the bundled 1600×1000 (16:10) zinc cover so a card never shows
 * a blank/low-resolution placeholder.
 */
export function thumbnailForTraining(training: string): string {
  const suffix = `/${trainingSlug(training)}.jpg`;
  const entry = Object.entries(trainingThumbnails).find(([path]) =>
    path.endsWith(suffix),
  );
  return entry?.[1] ?? courseCoverFallback;
}

/**
 * Case-, accent- and punctuation-insensitive key for course/support and class
 * names, so a filter or a class comparison does not depend on how the row was
 * typed ("Réseaux & Sécurité" === "reseaux-securite"). Never empty when the
 * input has at least one letter or digit.
 */
export function normalizeCourseName(value: string | null | undefined): string {
  return (value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// The planification and the branch material catalog do not always spell a
// language the same way ("Anglais" vs "English"), so both sides are folded to
// one canonical token before they are compared. Without this, the dropdown
// listed the same matière twice and a course tagged "English" never counted
// under the branch's "Anglais" material.
const SUBJECT_ALIASES: Record<string, string> = {
  anglais: "anglais",
  english: "anglais",
  francais: "francais",
  french: "francais",
  arabe: "arabe",
  arabic: "arabe",
  // Branch curricula are usually French while teachers type the matière in
  // English ("Web Development" for "Développement Web").
  development: "developpement",
  developpement: "developpement",
  accounting: "comptabilite",
  comptabilite: "comptabilite",
  logistics: "logistique",
  logistique: "logistique",
  warehouse: "entrepot",
  entrepot: "entrepot",
};

/**
 * Multi-word disciplines do not fold token by token ("web development" vs
 * "développement web" share no token order). These phrases are rewritten before
 * the token pass, so the order no longer matters.
 */
const SUBJECT_PHRASES: [RegExp, string][] = [
  [/\bweb development\b/g, "developpement web"],
  [/\bdeveloppement web\b/g, "developpement web"],
  [/\bcyber security\b/g, "cybersecurite"],
  [/\bcybersecurity\b/g, "cybersecurite"],
  [/\bnetwork security\b/g, "reseaux cybersecurite"],
  [/\bnetworking\b/g, "reseaux"],
];

/**
 * Normalized, alias-folded key for a subject name. Used to deduplicate the
 * matière options and to compare a course against a material, so
 * "Anglais"/"English" and "Français"/"French" are one subject.
 */
export function subjectAliasKey(value: string | null | undefined): string {
  return normalizeCourseName(value)
    .split(" ")
    .map((token) => SUBJECT_ALIASES[token] ?? token)
    .join(" ");
}

/**
 * Phrase-aware key used to compare a course's matière with a branch material.
 * Rewrites known bilingual phrases first ("Web Development (React & Node.js)"
 * → "developpement web react node js"), then applies the token aliases.
 */
function subjectPhraseKey(value: string | null | undefined): string {
  let text = normalizeCourseName(value);
  for (const [pattern, replacement] of SUBJECT_PHRASES) {
    text = text.replace(pattern, replacement);
  }
  return text
    .split(" ")
    .map((token) => SUBJECT_ALIASES[token] ?? token)
    .join(" ");
}

/**
 * Whether two subject names refer to the same matière. Normalized equality is
 * the common case; a whole-word extension also matches so a course titled
 * "Anglais technique" still belongs to the scheduled subject "Anglais". A
 * short fragment (under four characters) never matches by containment, which
 * keeps an accidental "art" from swallowing "arts plastiques".
 */
export function subjectNamesMatch(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const left = subjectAliasKey(a);
  const right = subjectAliasKey(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const [shorter, longer] =
    left.length <= right.length ? [left, right] : [right, left];
  if (shorter.length < 4) return false;
  return new RegExp(`(^| )${shorter}( |$)`).test(longer);
}

/**
 * Alias-folded key for a branch material, one step stricter than
 * `subjectAliasKey()`: ERP and SAP name the same discipline in a class file
 * ("ERP Consulting" / "SAP consulting"), so a subject option list offers it
 * once. Deliberately separate from `subjectAliasKey()` — class names are
 * compared with that one, and folding SAP into ERP there would make two
 * genuinely different classes look identical.
 */
export function materialAliasKey(value: string | null | undefined): string {
  return subjectPhraseKey(value)
    .split(" ")
    .map((token) => (token === "sap" || token === "erp" ? "erp" : token))
    .join(" ");
}

/** Whole-word token set, used for order-insensitive discipline matching. */
function subjectTokens(key: string): Set<string> {
  return new Set(key.split(" ").filter(Boolean));
}

/**
 * Whether two branch materials / subjects are the same matière to schedule.
 *
 * Equality after alias folding is the common case. Token containment then
 * handles two real-world spellings that plain equality misses:
 * "Développement Web" vs "Web Development (React & Node.js)" (after phrase
 * folding) and "Réseaux & Cybersécurité" vs "Cybersecurity Networking". Every
 * token of the shorter side must appear in the longer one, and the shorter side
 * must have at least two tokens, so a one-word matière cannot swallow every
 * course that happens to mention it.
 */
export function materialNamesMatch(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const left = materialAliasKey(a);
  const right = materialAliasKey(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const leftTokens = subjectTokens(left);
  const rightTokens = subjectTokens(right);
  const [smaller, larger] =
    leftTokens.size <= rightTokens.size
      ? [leftTokens, rightTokens]
      : [rightTokens, leftTokens];
  if (smaller.size >= 2 && [...smaller].every((token) => larger.has(token))) {
    return true;
  }
  return subjectNamesMatch(a, b);
}

/**
 * Clean display label for a curriculum material / subject.
 *
 * Old rows stored attachment payloads as a JSON string in a text-ish column, so
 * a naive `.trim()` put `[{"name":"Cisco NetAcad…"}]` straight into the student
 * MATIÈRES dropdown. A JSON array/object is parsed and its first usable
 * `name`/`title`/`subject` is returned; anything unparseable is dropped (empty
 * string) rather than rendered. Plain strings are returned trimmed.
 */
export function cleanMaterialLabel(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!text) return "";
  if (!text.startsWith("[") && !text.startsWith("{")) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    for (const entry of entries) {
      if (typeof entry === "string") {
        const nested = cleanMaterialLabel(entry);
        if (nested) return nested;
        continue;
      }
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      for (const key of ["name", "title", "subject", "material", "label"]) {
        const candidate = record[key];
        if (typeof candidate === "string" && candidate.trim()) {
          return candidate.trim();
        }
      }
    }
  } catch {
    // Not JSON after all — an unparseable payload is never a usable label.
  }
  return "";
}

/** `published_at` timestamp rendered as "Added Sep 25, 2026". */export function formatPublished(published: string): string {
  return new Date(published).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

/**
 * Stable identity for a scheduled course. Teacher-created rows have a database
 * `id`; the statically seeded schedule entries (src/lib/trainings.ts COURSES)
 * have none, so they are identified by name + slot instead.
 *
 * Never compare seeded courses on `id` alone: every one of them is `undefined`,
 * so an `=== undefined` test matches the first seeded course in the list and
 * silently swaps whichever course is open.
 */
export function courseKey(course: {
  id?: string;
  name: string;
  day?: string;
  time?: string;
}): string {
  return course.id ?? `${course.name}-${course.day ?? ""}-${course.time ?? ""}`;
}
