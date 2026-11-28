# External Event Registration Design

## Intent

Let event organizers publish an external registration form and give teachers
and students a direct, safe link to it from the shared event details dialog.
Keep this change compatible with the app's client-only Supabase setup, which
cannot securely restrict access to participant records.

## Goals

- Add an optional registration URL to event creation and editing.
- Accept only `http://` or `https://` URLs; save an empty value as `null`.
- Show a prominent external-registration action in both teacher and student
  event details when a URL exists.
- Preserve the teacher's existing `events.attendees` RSVP behavior.

## Non-goals and constraints

- Do not add `event_registrations`, internal student registration, or an admin
  participant roster. The shared anon key and permissive anon policies would
  expose registration identities and profile details to every client.
- Do not change the existing teacher RSVP storage or student event behavior
  beyond displaying the external link.
- Existing database schema changes are applied manually; include an idempotent
  migration and guard writes against deployments where it has not been run.

## Approaches

- **Authenticated backend for internal registrations:** supports private
  registration and an organizer-only roster, but requires trusted server-side
  authorization beyond this frontend-only change.
- **External-link-only registration (selected):** adds a nullable URL and a
  shared external action, avoids storing new participant data, and preserves
  the teacher's existing RSVP separately. It does not provide in-app student
  registration or an admin registration roster.

## Behavior and implementation calls

- Since external links are the only new registration mode, use an optional
  `Lien d'inscription` URL field rather than a mode selector with an unavailable
  internal option. A blank field clears the stored URL.
- Add `registration_url` to `events` in the base schema and through a dedicated
  SQL migration, then map it through the existing event data layer.
- Validate the URL in the form and render it as a new-tab link with
  `rel="noopener noreferrer"` and an external-link icon.
- The shared event modal shows the external action for either portal when a
  usable URL is present. The teacher RSVP remains a separate action; students
  see no internal RSVP action.
