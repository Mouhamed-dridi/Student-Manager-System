# SSM — Full Technology Stack

**Project:** Student Manager System (SSM) — training-center SaaS for an operator, teachers and students.
**Verified against:** `package.json`, `vite.config.ts`, `tsconfig*.json`, `src/`, `supabase/` on **2026-12-03**.
**Shape:** frontend-only React SPA + Supabase as the entire backend (BaaS). There is **no custom API server, no Node/Express layer, no serverless function** in this repo.

> `md/techstack.md` describes an unrelated Flutter recipe app — it is **not** this project's stack. This file is.

---

## 1. Architecture at a glance

```text
┌─────────────────────────────────────────────────────────────────────┐
│ BROWSER (SPA, no SSR)                                                │
│  React 19 + TypeScript + Vite 8 + Tailwind v4 + shadcn/ui (Base UI)  │
│  react-router-dom (4 routes) · sections-as-state (ViewHistory)       │
│  i18n (en/fr) · dark mode · cookie sessions · license gate           │
└───────────────┬─────────────────────────────────────────────────────┘
                │  @supabase/supabase-js (anon / publishable key)
                │  PostgREST  ·  Storage  ·  Realtime (postgres_changes)
┌───────────────▼─────────────────────────────────────────────────────┐
│ SUPABASE CLOUD                                                       │
│  Postgres (20+ tables, RLS "anon all")                               │
│  Storage (public buckets: cours-*, event-covers, exam, Logo, …)      │
│  Realtime publication (students, teachers, courses, events, quizzes…)│
│  No Auth · No Edge Functions · No custom server                      │
└─────────────────────────────────────────────────────────────────────┘
```

**Why this shape:** every client shares one publishable key, passwords are plaintext columns compared client-side, and RLS grants full access to `anon`. This is a small-center tool, not a multi-tenant hardened SaaS — see §9.

---

## 2. Frontend stack

| Concern | Choice | Version | Notes |
|---|---|---|---|
| UI framework | **React** | 19.3.1 | Function components + hooks, `StrictMode` |
| DOM renderer | **react-dom** | 19.3.1 | `createRoot` |
| Language | **TypeScript** | ~6.0.3 | `verbatimModuleSyntax`, `erasableSyntaxOnly`; `strict` **off** |
| Build tool / dev server | **Vite** | 8.4.1 | `@vitejs/plugin-react` 6.3.1 |
| Styling engine | **Tailwind CSS** | 4.3.5 | v4 via `@tailwindcss/vite`, **no `tailwind.config.js`** |
| Theme tokens | `@theme inline` in `src/index.css` | — | OKLCH color scale, radius scale, dark variant |
| Component kit | **shadcn/ui** (`base-nova`) | CLI 4.24.0 (dev) | Wraps **Base UI**, not Radix |
| Primitive lib | **@base-ui/react** | 1.9.0 | Dialog, Select, Tabs, Switch, Sheet… |
| Variants | **class-variance-authority** | 0.7.1 | `button.tsx` etc. |
| Class merging | **clsx** + **tailwind-merge** | 2.1.1 / 3.7.3 | `cn()` in `src/lib/utils.ts` |
| Animation utilities | **tw-animate-css** | 1.4.0 | Tailwind v4-compatible |
| Routing | **react-router-dom** | 7.18.7 | `/login`, `/dashboard`, `/student`, `/teacher` |
| Icons (UI) | **lucide-react** | 1.87.0 | Everywhere in `components/ui` |
| Icons (brands) | **FontAwesome 7** | 7.3.1 | LinkedIn / WhatsApp / envelope on profile pages only |
| Font | **Geist Variable** | 5.3.0 | Self-hosted via `@fontsource-variable/geist` |
| Charts | **recharts** | 3.11.3 | Dashboard widgets (needs the `react-is` peer) |
| PDF export | **jsPDF** + **jsPDF-AutoTable** | 4.2.1 / 5.0.9 | Planning, payments, attendance |
| Spreadsheet engine | **SheetJS (`xlsx`)** | 0.18.5 | `.xlsx`/`.csv` read + write, isolated in `src/lib/spreadsheet.ts` |
| Backend client | **@supabase/supabase-js** | 2.120.0 | The only network layer |
| React peer shim | **react-is** | 19.3.1 | Required at runtime by recharts |

### Frontend internals

- **Styling:** Tailwind v4 `@theme inline` tokens in `src/index.css`, shadcn `base-nova` style, `neutral` base color, CSS variables, Lucide icon library (`components.json`).
- **UI primitives in-repo:** `src/components/ui/` — button, card, dialog, sheet, select, tabs, segmented-tabs, table, input, textarea, label, checkbox, switch, separator, alert-dialog.
- **State:** no Redux/Zustand/react-query. Pages fetch in `useEffect` into local state, refresh on focus (`useRefetchOnFocus`) or Supabase Realtime (`subscribeToTable`).
- **Navigation:** 4 real routes; all in-app screens are *sections* swapped through a `pages` map driven by `src/hooks/viewHistory.ts` + `ViewHistoryProvider.tsx`.
- **i18n:** `src/lib/i18n.ts` — module-level `useSyncExternalStore` store keyed by the English copy; `LANGUAGE_OPTIONS = en | fr`; stale `"ar"` normalizes to `en`.
- **Branding/theme:** `src/lib/branding.ts` + `center_settings` row 1; `dark` class on `<html>`; cached in `localStorage` (`ssm-settings`, `ssm-theme`, `ssm-language`).
- **Sessions:** cookies via `src/lib/session.ts` (`role`, `currentStudentId`, `currentTeacherId`, 24h) — **not** Supabase Auth.
- **Data layer:** single file `src/lib/api.ts` (~6,600 lines) — all queries, mappers (`snake_case` → `camelCase`), schema probes, `withTimeout()`, storage uploads.
- **Spreadsheet I/O:** `src/lib/spreadsheet.ts` is the only module that imports `xlsx`; it caps uploads at 10 MB / 20k rows / 256 columns, validates the container, and neutralizes formula injection on export. All importer/exporter modules call it.
- **Lint:** oxlint 1.96; `react/purity` is turned off because date formatting during render is intentional and the rule was introduced by the upgrade.
- **Scale:** ~190 TS/TSX files, ~47.6k source lines, 14 page domains (`students`, `teachers`, `branches`, `planification`, `pay`, `absence`, `events`, `publications`, `settings`, `teacher-portal`, `student-portal`, `dashboard`, `users`, `trash`).

---

## 3. Backend stack (Supabase BaaS)

| Concern | Choice | Details |
|---|---|---|
| Database | **PostgreSQL** (Supabase-managed) | 20+ tables, `uuid` PKs, jsonb, `text[]`, `time` |
| API | **PostgREST** (auto-generated REST) | Queried only via `supabase-js`; no hand-written endpoints |
| Auth | **None** (no Supabase Auth) | Cookie session + plaintext `password` column |
| Authorization | **RLS policies `<table>_anon_all`** | `using (true) with check (true)` — no real authz |
| File storage | **Supabase Storage** | Public buckets, anon select/insert policies |
| Realtime | **Supabase Realtime** | `postgres_changes` on a fixed table list |
| Functions / Edge | **Not used** | No `supabase/functions/` directory |
| Migrations | **SQL files applied manually** | SQL Editor; not CLI migrations |
| SQL location | `supabase/schema.sql` + 30 patch files | Must be pasted, not auto-applied |

### Tables (public schema)

`programs`, `trainings`, `students`, `teachers`, `payments`, `settings` (legacy key/value),
`center_settings` (single row, `id = 1`), `attendance`, `absence_billets`, `courses`,
`course_reviews`, `events`, `exams`, `grades`, `publications`, `planning`, `quizzes`,
`quiz_responses`, `branches`, `branch_materials`, `user_profiles`.

Additional objects referenced conditionally: `operators`, `payment_history` (optional, skipped by backup when absent).

### Storage buckets (case-sensitive)

| Bucket | Holds |
|---|---|
| `cours` | Legacy course thumbnails (kept for absolute URLs) |
| `cours-covers` | Course cover images (≤400px JPEG) |
| `cours-PDF` | Course PDF materials |
| `cours-videos` | Course video materials |
| `event-covers` | Event covers |
| `university-logo` | Legacy center logo |
| `Logo` | Current center logo (`center_settings.logo_url`) |
| `exam` | Exam PDF attachments |
| `profilePictuer` | Avatars (spelling is intentional; created by migration) |

### Realtime publication

`students`, `teachers`, `courses`, `publications`, `course_reviews`, `events`,
`quizzes`, `quiz_responses`, `center_settings` (the last needs
`center-settings-realtime-migration.sql` on older projects). Attendance and payments
are **not** realtime — they refresh on focus.

### Domain logic that lives in SQL/data

- Soft delete everywhere (`is_deleted` + `deleted_at`), hard delete only via trash for people/publications/attendance/payments, cascade only for exams → grades.
- Denormalized snapshots: `attendance.student_name`, `course_reviews.student_name`, `exams.program`/`training` (text), `events.organizers/members/attendees` (`uuid[]` with no names).
- `planning` stores the category implicitly through `session_type`; `custom_session_type` carries free-text exam kinds.
- Payments keep a jsonb `edit_history` audit trail (`changedAt`, `changedBy`, `actionType`, `changes`).
- `center_settings` is a CHECK-pinned single row (`id = 1`) with license fields and `last_backup_at`.

### Optional-column probing (important for any future change)

PostgREST rejects unknown columns, so `api.ts` probes at runtime before writing:
`hasBranchesSchema`, `detectPaymentsCapabilities`, `hasCourseMaterialsColumn`,
`hasEventsTable`, `hasEventAttendeesColumn`, `hasExamAttachmentColumn`,
`hasExamSemesterColumn`, `examClassColumns`, `hasPlanningClassTimeColumns`,
`missingQuizColumns`/`assertQuizzesReady`. Reads degrade to empty data; writes throw an
actionable "run `<file>.sql`" message.

---

## 4. Cloud tools & services

| Service | Role in this project |
|---|---|
| **Supabase Cloud** | Hosted Postgres, PostgREST, Storage, Realtime for the whole app |
| **Supabase Dashboard → SQL Editor** | The deployment mechanism for every `.sql` file |
| **Supabase Storage CDN** | Public URLs for covers, PDFs, videos, logos, avatars, exam files |
| **Supabase Realtime** | Live refresh of lists without polling |
| **Vercel** (optional, skill installed) | Static SPA hosting; **no `vercel.json` in the repo** — SPA rewrite must be configured |
| **Git / GitHub** | Source control only; **no CI workflow** in the repo |
| **Local CDP (Chrome DevTools Protocol)** | `localhost:5173`, debug port `9222` for `cleardata.ps1` and `.tmp-*.mjs` scripts |
| **PowerShell 7 (`pwsh`)** | `check.ps1`, `probe-qcm.ps1`, `cleardata.ps1`, `.tmp-*.mjs` probes |
| **OpenCode agent runtime** | This development environment (see §8) |

No Docker, no Kubernetes, no queue, no cache, no email/SMS provider, no payment gateway.

---

## 5. Libraries — exact install (frontend)

Everything is npm (lockfile: `package-lock.json`). No yarn/pnpm workspace.

### Runtime dependencies

```bash
npm install \
  react@^19.3.1 react-dom@^19.3.1 react-is@^19.3.1 \
  react-router-dom@^7.18.7 \
  @base-ui/react@^1.9.0 \
  class-variance-authority@^0.7.1 clsx@^2.1.1 tailwind-merge@^3.7.3 \
  lucide-react@^1.87.0 \
  @fontsource-variable/geist@^5.3.0 \
  @fortawesome/fontawesome-svg-core@^7.3.1 \
  @fortawesome/free-brands-svg-icons@^7.3.1 \
  @fortawesome/free-regular-svg-icons@^7.3.1 \
  @fortawesome/free-solid-svg-icons@^7.3.1 \
  @fortawesome/react-fontawesome@^3.5.0 \
  @supabase/supabase-js@^2.120.0 \
  recharts@^3.11.3 \
  jspdf@^4.2.1 jspdf-autotable@^5.0.9 \
  xlsx@^0.18.5
```

### Dev dependencies

```bash
npm install -D \
  vite@^8.4.1 @vitejs/plugin-react@^6.3.1 \
  tailwindcss@^4.3.5 @tailwindcss/vite@^4.3.5 tw-animate-css@^1.4.0 \
  typescript@~6.0.3 \
  oxlint@^1.96.0 shadcn@^4.24.0 \
  @types/node@^24.19.4 @types/react@^19.3.3 @types/react-dom@^19.3.0
```

### One-shot

```bash
npm install          # or: npm ci
npm run dev          # http://localhost:5173 (also RUN.bat)
npm run lint         # oxlint
npx tsc -b           # the only typecheck
npm run build        # tsc -b && vite build → dist/
npm run preview      # serve dist/
```

**Requirement:** a modern Node LTS compatible with Vite 8 (Node 20.19+ / 22.12+). No version is pinned in `package.json` and there is no `.nvmrc`.

### Frontend config files

| File | Purpose |
|---|---|
| `vite.config.ts` | React + Tailwind plugins, `@` → `src` alias |
| `tsconfig.json` / `tsconfig.app.json` / `tsconfig.node.json` | project references; target ES2023, bundler resolution |
| `components.json` | shadcn: `base-nova`, `neutral`, CSS variables, Lucide |
| `.oxlintrc.json` | oxlint + react/typescript/oxc plugins, ignores `.agents/**` |
| `index.html` | Vite entry, `/src/main.tsx` |
| `src/index.css` | Tailwind v4 import + `@theme inline` tokens + shadcn CSS |

---

## 6. Backend install / provisioning (no server to install)

### 6.1 Environment

Root `.env.local` **only** (never `supabase/.env`):

```bash
VITE_SUPABASE_URL=https://YOUR-PROJECT-REF.supabase.co
VITE_SUPABASE_ANON_KEY=YOUR-ANON-OR-PUBLISHABLE-KEY
# or the newer key name:
# VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_...
```

`src/lib/supabase.ts` throws at import when missing. Restart Vite after edits.

### 6.2 Database

1. Create a Supabase project (free tier is enough).
2. Open **SQL Editor** and run `supabase/schema.sql` top to bottom. It creates tables, indexes, the storage buckets + anon policies, the realtime publication and the `anon` RLS policies.
3. Run the patch files your live project needs (schema.sql never alters existing tables):

   ```text
   qcm-migration.sql                     absence-billets-migration.sql
   absences-migration.sql                events-location-migration.sql
   publications-type-migration.sql       events-registration-link-migration.sql
   exams-type-duration-migration.sql     branches-materials-migration.sql
   exam-attachment-migration.sql         payments-plan-migration.sql
   exams-semester-migration.sql          center-settings-migration.sql
   exams-class-migration.sql             center-settings-realtime-migration.sql
   exams-class-backfill.sql              teacher-avatar-migration.sql
   courses-material-id-migration.sql     profile-picture-bucket-migration.sql
   course-subject-migration.sql          user-profiles-migration.sql
   planning-notes-migration.sql          planning-material-migration.sql
   planning-jury-migration.sql           planning-meeting-url-migration.sql
   planning-session-type-migration.sql   planning-custom-session-type-migration.sql
   planning-room-migration.sql           planning-class-time-migration.sql
   planning-program-training-migration.sql
   backfill-teacher-classes.sql          (optional, review first)
   ```

4. Verify connectivity and schema with the probe script:

   ```powershell
   .\check.ps1          # URL, tables, anon read, QCM columns, throwaway quizzes insert/delete
   .\probe-qcm.ps1      # QCM-only variant
   ```

### 6.3 Storage

`schema.sql` creates and grants the base buckets. Two extra buckets come from patches:

```sql
-- profile photos
insert into storage.buckets (id, name, public) values ('profilePictuer','profilePictuer',true);
-- exam PDFs
insert into storage.buckets (id, name, public) values ('exam','exam',true);
```

Bucket ids are **case-sensitive** (`cours-PDF`, `Logo`, `profilePictuer`). Uploads run as
`anon`; without an insert policy the app shows the exact SQL file to run.

### 6.4 Realtime

Already in `schema.sql`, but on older projects run
`center-settings-realtime-migration.sql` and the QCM block in `qcm-migration.sql`.
Enable Realtime for `students`, `teachers`, `courses`, `publications`, `course_reviews`,
`events`, `quizzes`, `quiz_responses`, `center_settings`.

### 6.5 "Backend library" reality

There is **no backend package to install**. The backend is:

- Postgres DDL (`supabase/*.sql`),
- Supabase platform services,
- `@supabase/supabase-js` on the client.

The closest thing to backend code is `src/lib/api.ts` — treat it as the repository/service layer.

---

## 7. Feature → stack map

| Feature | Frontend | Backend |
|---|---|---|
| Login / roles | `LoginPage.tsx`, `session.ts` (cookies) | `students` / `teachers` plaintext `password`, `blocked` |
| Operator dashboard | `pages/dashboard/*`, Recharts, widget prefs in `localStorage` | reads across tables |
| Students / teachers CRUD | forms, sheets, list views, Excel import/export | `students`, `teachers`, `user_profiles` |
| Classes / branches | `branches/*`, `materialSpecialty.ts`, `planningConflicts.ts` | `branches`, `branch_materials`, `planning`, `students.training_id` |
| Timetable / planning | `PlanningPage`, `BranchPlanningPage`, `PlanningEntryForm` | `planning` (+ `custom_session_type`, material, jury) |
| Exams / grades | `CreateExamView`, `ExamScoreView`, `ExamForm` | `exams`, `grades`, `exam` bucket |
| QCM quizzes | `QcmPage`, `QuizBuilder` | `quizzes` (jsonb `questions`), `quiz_responses` |
| Payments | `pay/*`, receipts, `exportPayments` | `payments` (+ `edit_history` jsonb) |
| Absences / billets | `absence/*`, A5 print modal | `attendance`, `absence_billets` |
| Events / publications | `events/*`, `publications/*`, `EventCard` | `events`, `publications`, `event-covers` |
| Courses | `CoursesPage`, `CourseDetailPage`, reviews | `courses`, `course_reviews`, `cours-*` buckets |
| Settings / branding | `SettingsPage`, `LicenseTab` | `center_settings` row 1 |
| Backup / restore | `BackupExportPage`, `fullBackup.ts`, `spreadsheet.ts` | 14 core tables, JSON/SQL restore |
| License | `license.ts`, `LicenseLockScreen` | `center_settings` license columns |

---

## 8. Vibe-coding stack (AI-assisted development)

### 8.1 Agent instructions & guardrails

| File / folder | Role |
|---|---|
| `AGENTS.md` | The canonical project brief for coding agents: commands, architecture, gotchas, schema rules |
| `GEMINI.md` | Secondary agent brief |
| `.opencode/command/verify-fix.md` | `/verify-fix` workflow: confirm live schema before editing Supabase code |
| `docs/superpowers/specs/` | Design specs (`exam-class-assignment`, `planning-session-type`, `external-event-registration`) |
| `docs/superpowers/plans/` | Implementation plans paired with the specs |
| `vibe-code-prompts-{operator,teacher,student,backend}.md` | Prompt packs per role / layer |
| `PRD*.md`, `TDD*.md`, `project-info.md`, `logic.md`, `UX.md` | Product / design context |
| `init/`, `md/`, `claude/`, `fix/` | Historic specs and fix logs (not app code) |
| `.tmp-*.mjs`, `check.ps1`, `cleardata.ps1` | Debug/probe scripts (do not ship) |

### 8.2 Installed agent skills (`.agents/skills/`; tracked in `skills-lock.json` where pinned)

| Skill | Source | Used for |
|---|---|---|
| `brainstorming` | obra/superpowers | Explore a feature before building |
| `writing-plans` | obra/superpowers | Turn a spec into a step plan |
| `using-superpowers` | obra/superpowers | Skill-discovery workflow |
| `shadcn` | shadcn/ui | Add / fix / compose shadcn + Base UI components |
| `migrate-radix-to-base` | shadcn/ui | Radix → Base UI migration rules |
| `landing-page-design` | elayadesign/ai-design-skills | Page structure, type, spacing, conversion copy |
| `figma-designer` | elayadesign/ai-design-skills | Figma variables, auto-layout, components, tokens |
| `firecrawl` + 12 children (`search`, `scrape`, `crawl`, `map`, `extract`, `interact`, `monitor`, `parse`, `download`, `agent`, `alexandria`, `research-index`, `developer-index`) | firecrawl/cli | Web research, docs lookup, structured extraction |
| `supabase` | supabase | Database/Auth/Storage/Realtime/RLS guidance |
| `supabase-postgres-best-practices` | supabase | Schema, indexes, migrations, RLS, query tuning |
| `vercel-react-best-practices` | vercel | React/Next performance rules (React parts apply) |
| `vercel-composition-patterns` | vercel | Component composition APIs |
| `vercel-react-native-skills` | vercel | Installed, **not applicable** (no React Native) |
| `deploy-to-vercel` | vercel | Optional static deploy |

Additional harness-level capabilities referenced by those skills: **Neon MCP** (Postgres
branch tooling), **Firecrawl** (live-web research) and **Figma MCP** (design file editing).
They assist development; none of them are runtime dependencies of the shipped app.

### 8.3 Vibe-coder skill map (what you actually need)

| Skill | Why it matters here |
|---|---|
| **Prompting with schema truth** | PostgREST fails on unknown columns → always confirm live columns before generating queries |
| **Supabase/Postgres literacy** | RLS, policies, `onConflict`, jsonb vs `text[]`, `time` vs `text` |
| **React 19 + hooks discipline** | `useEffect` fetching, focus refetch, no react-query |
| **Tailwind v4 / Base UI** | No `tailwind.config.js`; `Select.Value` needs `items` or sentinels leak |
| **TypeScript pragmatism** | `strict` off, but `verbatimModuleSyntax` + `noUnusedLocals` enforced |
| **Spec → plan → verify loop** | `docs/superpowers`, `/verify-fix`, `npm run lint`, `npx tsc -b` |
| **Honest scope control** | No tests, no CI — manual probe scripts are the safety net |
| **Security awareness** | Anyone with the key can read/write; never add sensitive data |

---

## 9. Security & constraints (read before extending)

- **No Supabase Auth accounts.** One shared anon/publishable key for all users; RLS is permissive by design.
- **Plaintext passwords** in `students`/`teachers`; role/identity in cookies (client-editable).
- **Public storage buckets** — uploaded PDFs, videos, avatars and exam files are world-readable.
- **License check is client-side** (`src/lib/license.ts`, mirrored in `token.md`); trivially bypassable.
- **Never store secrets** in the DB, buckets or `.env.local` beyond the Supabase public key.
- **`xlsx@0.18.5` (npm) has unfixed advisories** (prototype pollution / ReDoS). Mitigated by the size/row/column caps and single-module isolation; migrating to the SheetJS CDN build or another engine is the long-term fix.
- **Do not read/commit** `superbase/passwordBD` (a stray folder; ignore it).

---

## 10. Deliberately absent

- No Node/Express/Nest/Fastify backend, no tRPC, no GraphQL.
- No Supabase Edge Functions.
- No tests (unit/e2e), no CI/CD pipeline, no formatter config.
- No Auth provider (Clerk/Auth0/Supabase Auth), no email/SMS, no Stripe.
- No Docker, no observability/APM, no analytics.
- No PWA/service worker, no SSR, no ISR.

---

## 11. Reproduce from zero — checklist

```text
[ ] Node LTS + npm
[ ] git clone  →  npm ci
[ ] Create Supabase project
[ ] SQL Editor: supabase/schema.sql
[ ] SQL Editor: required patch files (§6.2)
[ ] Env: root .env.local with VITE_SUPABASE_URL + (VITE_SUPABASE_ANON_KEY | VITE_SUPABASE_PUBLISHABLE_KEY)
[ ] .\check.ps1   → all green
[ ] npm run dev   → http://localhost:5173
[ ] Login: admin / admin123 (operator); teachers by exact name; students case-insensitive
[ ] npm run lint  &&  npx tsc -b   → no new warnings
[ ] npm run build → dist/  → host statically (Vercel/Netlify with SPA rewrite)
```

---

*Keep this file updated when `package.json` or `supabase/schema.sql` changes. `AGENTS.md` remains the operational rulebook; this is the inventory.*
