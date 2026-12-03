Inspect the actual files in this repo (`src/`, `supabase/`, `.gitignore`, `package.json`) and fix ONLY the P0 security and authentication issues first. Do not touch P1 UI/performance items yet.

P0 scope:

1. Lock down Supabase RLS & Storage: remove open `for all to anon using (true)` policies on sensitive tables (`students`, `teachers`, `payments`, `grades`, `attendance`, `exams`, `publications`, `planning`, `quizzes`, `quiz_responses`, `absence_billets`, `center_settings`), enforce scoped role/user policies, stop returning plaintext passwords or `select *` password columns, restrict Storage buckets, and keep `service_role` out of client code.
2. Fix authentication & authorization: remove hardcoded `admin`/`admin123` and default plaintext passwords (`std123`/`tch123`), stop trusting client cookies (`role`, `currentStudentId`, `currentTeacherId`) for access control, and enforce authorization server-side / in RLS.
3. Fix licensing & quiz/exam integrity: prevent client-writable license bypasses/expiry edits, do not send `correctIndex` to quiz clients, and validate/score quiz responses server-side rather than trusting client `score`.
4. Repo secrets & hygiene: remove `.tmp-*` debug files and check/remove sensitive files like `superbase/passwordBD`, add `.tmp-*` and local secret patterns to `.gitignore`, and list any keys/passwords that must be rotated.

After making changes, run `npx tsc -b` and `npm run build`, and list exact SQL migrations or manual dashboard steps needed.
