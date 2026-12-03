Inspect the actual files in this repository first (`supabase/schema.sql`, all SQL patch files under `supabase/`, `src/lib/supabase.ts`, `src/lib/api.ts`, `src/lib/session.ts`, `src/pages/LoginPage.tsx`, `src/App.tsx`, and storage upload/read callers). Do NOT guess or rewrite the app blindly—list what you find and apply changes safely in small, verified steps.

Tasks to Execute:

1. Revoke permissive `anon` access and enable RLS on all exposed public tables:
   - Remove or replace permissive `for all to anon using (true) with check (true)` (`*_anon_all`) policies on sensitive tables (`students`, `teachers`, `payments`, `grades`, `attendance`, `exams`, `publications`, `planning`, `quizzes`, `quiz_responses`, `absence_billets`, `center_settings`, `user_profiles`, `operators`, etc.).
   - Ensure `ALTER TABLE public.<table> ENABLE ROW LEVEL SECURITY;` is explicitly set on all public tables, revoke overly broad `anon` / `authenticated` privileges where appropriate, and grant only the specific operation privileges (`SELECT`, `INSERT`, `UPDATE`, `DELETE`) needed per role.
2. Write role- and ownership-scoped RLS policies (and helper functions/views carefully):
   - Scope access cleanly across `operator`, `teacher`, and `student` roles (for example using `(select auth.uid())` / role claims or mapped user records) so students only access their own data and allowed class/exam/course resources, teachers only manage their assigned classes/planning/exams/grades/courses, and operators manage center operations.
   - Keep `service_role` out of client code and ensure any views/functions respect security boundaries (such as `security_invoker = true` on views and fixed `search_path` if functions are used).
3. Lock down Storage buckets and `storage.objects` policies:
   - Audit all buckets (`cours`, `cours-covers`, `cours-PDF`, `cours-videos`, `event-covers`, `university-logo`, `Logo`, `exam`, `profilePictuer`).
   - Restrict write/update/delete operations to authorized authenticated roles/owners, keep private/sensitive buckets (such as `exam` or private student files) protected rather than world-writable by `anon`, and align client upload/download paths with the new policies.
4. Organize SQL migrations and reduce runtime schema drift:
   - Structure Supabase schema/security/storage changes into clean, ordered migration files (e.g., under `supabase/migrations/`) rather than relying solely on scattered manual patches, while keeping `supabase/schema.sql` aligned as a reference snapshot.
   - Document clearly which SQL migrations and Supabase Dashboard settings (Auth providers, bucket visibility, policies) must be applied manually.

Rules & Verification:

- Do not break existing portals (operator, teacher, student), payments/receipts, attendance tickets, timetables, exam schedules/grades, or core workflows.
- Run `npm run lint`, `npx tsc -b`, and `npm run build` after frontend updates, and provide a checklist to verify RLS denial for unauthenticated (`anon`) requests and cross-user access.
