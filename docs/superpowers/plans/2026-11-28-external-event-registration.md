# External Event Registration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add optional external registration URLs to event creation/editing and open them safely from both teacher and student event details.

**Architecture:** Persist a nullable `registration_url` on `events` through the existing API data layer and a manual idempotent migration. The existing shared event-details modal will render an external action when the URL is valid; the teacher's current `events.attendees` RSVP remains separate and unchanged.

**Tech Stack:** React 19, TypeScript, Vite, Supabase JS, Tailwind CSS, lucide-react, module-level English/French i18n.

**Spec:** `docs/superpowers/specs/2026-11-28-external-event-registration-design.md`

## Global Constraints

- External links are the only new registration mode; do not add `event_registrations`, in-app student registration, or an admin participant roster.
- Keep the existing teacher RSVP backed by `events.attendees`.
- Accept only `http://` and `https://` registration URLs; blank input saves as `null`.
- Open external links with `target="_blank"` and `rel="noopener noreferrer"`.
- Supabase schema changes are applied manually; provide an actionable migration hint when a non-empty registration URL cannot be saved.
- Keep Supabase I/O in `src/lib/api.ts`, wrap query builders with `withTimeout()`, and use existing translation and component patterns.
- Do not add test tooling; this repository has no test runner. Verify with `npm run lint` and `npx tsc -b`.

## Review Focus

- **Existing events with no `registration_url` column** must still list and render without errors; a new URL must fail with the migration filename, not silently disappear. Verify through the API probe/failure path and TypeScript build in Task 1.
- **Blank or cleared form input** must persist as `null`, including when editing an event that previously had a URL. Verify the form payload and save flow in Task 2.
- **Malformed, non-HTTP, or non-HTTPS values** must be rejected before save. Verify form validation in Task 2.
- **A legacy stored invalid URL** must not become an unsafe or broken external action. Verify the modal only renders a usable `http(s)` URL in Task 2.
- **The teacher RSVP** must remain available and continue working independently of an external link; student details must show only the external action. Verify both portal variants in Task 2.

---

### Task 1: Persist the external registration URL

**Files:**
- Create: `supabase/events-registration-link-migration.sql`
- Modify: `supabase/schema.sql`
- Modify: `src/lib/api.ts`

**Interfaces:**
- Produces optional `AppEvent.registrationUrl?: string` with `""` representing an unset URL.
- Extends `saveEvent(values: Omit<AppEvent, "id" | "createdAt" | "attendees">, id?: string)` to persist `registration_url` when supported.
- The migration adds nullable `public.events.registration_url text` idempotently.

- [x] **Step 1: Add the database migration**

Create `supabase/events-registration-link-migration.sql` with an idempotent `ALTER TABLE public.events ADD COLUMN IF NOT EXISTS registration_url text;`.

- [x] **Step 2: Extend the event row and mapper**

Add `registrationUrl` to `AppEvent`, add optional `registration_url` to `EventRow`, and map missing/null values to `""` in `eventFromRow()`.

- [x] **Step 3: Probe and persist the optional column**

Add a cached `hasEventsRegistrationUrlColumn()` probe using the existing `hasColumn()` helper. Include `registration_url` in the `saveEvent()` payload when the column exists. If it is absent and a non-empty URL was supplied, throw an actionable error instructing the operator to run `supabase/events-registration-link-migration.sql`; omit the field for blank values on older schemas. Store a blank value as `null` when the column exists.

- [x] **Step 4: Validate the data-layer change**

Run: `npx tsc -b`

Expected: TypeScript build passes.

---

### Task 2: Edit and open external registration links

**Files:**
- Modify: `src/pages/events/EventsView.tsx`
- Modify: `src/pages/events/EventDetailsModal.tsx`
- Modify: `src/pages/events/eventFormat.ts`
- Modify: `src/lib/i18n.ts`

**Interfaces:**
- Consumes `AppEvent.registrationUrl` from Task 1.
- The form accepts an optional URL and passes it through `saveEvent`; it has no registration-mode selector.
- The shared modal uses the same external action for teacher and student portals and leaves the existing teacher `attendance` action unchanged.

- [x] **Step 1: Add the optional URL field to the event form**

Initialize the field from `initialEvent.registrationUrl`, render a labeled `type="url"` input with placeholder `https://forms.gle/... ou lien du formulaire`, and validate that any non-empty value parses as an `http:` or `https:` URL before saving. Trim it and pass an empty string when blank; the API maps that to SQL `null` so editing can clear a previously saved URL.

- [x] **Step 2: Add localized field and action labels**

Use the existing English-copy translation convention. Add the English labels and their French translations for `Registration link` / `Lien d'inscription` and `Register via external link` / `S'inscrire via le lien externe` in `src/lib/i18n.ts`.

- [x] **Step 3: Render the external action in the shared event modal**

When `asLink(event.registrationUrl)` returns a valid HTTP(S) URL, render a prominent link styled consistently with the modal actions, with a lucide external-link icon, `target="_blank"`, and `rel="noopener noreferrer"`. Do not render it for an absent or invalid URL. Keep the existing teacher RSVP button and count independent.

- [x] **Step 4: Verify the portal and form changes**

Run: `npm run lint`

Expected: lint passes with no new warnings beyond the four documented pre-existing warnings.

Run: `npx tsc -b`

Expected: TypeScript build passes.
