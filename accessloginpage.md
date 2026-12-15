# Accessing SSM

Start the app first:

```
npm run dev
```

Then open **http://localhost:5173** in your browser.

There is ONE login page for all three roles: `/login` → http://localhost:5173/login. It is a single form asking for a **name or email** and a **password** — no role selector.

## How the login resolves

There is no built-in operator account in a production build: `admin` / `admin123` was removed from the client, and no default teacher/student password (`tch123` / `std123`) exists either. **Development only:** `npm run dev` still accepts `admin` / `admin123` — that shortcut is gated on `import.meta.env.DEV` and is compiled out of `npm run build`.

1. **Auth mode** (`VITE_AUTH_MODE=auth` in `.env.local`): the form takes the account **email** + password, signs in through Supabase Auth, and `current_actor()` decides which portal opens. "Forgot password?" sends a reset link.
2. **Legacy mode** (default): the `legacy_login()` RPC checks, in order, **teachers** by email then by full name, then **students** by email then by full name — case-insensitive, ambiguity reported. Blocked accounts are refused after the password matches.
3. **Operators**, in both modes, sign in with the **email + password of their Supabase Auth account**, which must be linked to a row in `public.operators` (same email is enough). Run `supabase/operators-auth-migration.sql` and create the auth user in Supabase Dashboard → Authentication → Users first.
4. Anything else shows one generic "Incorrect name or password." error.

All data lives in Supabase — the browser only remembers who is currently logged in on this device, and `AuthGate` re-checks any Supabase session on load.

## 1. Operator (Admin) Dashboard

| | |
|---|---|
| **Login** | The operator's email |
| **Password** | Their Supabase Auth password |

To create the first operator: run `supabase/operators-auth-migration.sql`, add an auth user in Supabase Dashboard → Authentication → Users (same email, "Auto Confirm User" on), then insert the matching `operators` row — the seed block at the bottom of that file has the exact statement. The Operators screen is behind the operator portal, so the first row cannot be created from the UI. After that first sign-in, use **User Management → Operators**. The admin manages Students, Teachers, Pay, Absence, Publications, and User Management (blocking accounts, resetting passwords).

## 2. Teacher Portal

| | |
|---|---|
| **Login** | The teacher's **email** (preferred) or full name |
| **Password** | Set by the operator when the teacher is created |

Important: no teachers exist until you create one.

1. Sign in as an operator.
2. Go to **Teachers** → **Add Teacher**.
3. Fill the form. The Password field is prefilled with a **generated** password — keep it or type your own, then hand it to the teacher. It is not shown again.
4. Log in at `/login` with that email (or full name) + password.

Example: a teacher added as "Sami Bouzid" with the generated password logs in with `Sami Bouzid` or their email — name matching is case-insensitive and trimmed.

## 3. Student Portal

| | |
|---|---|
| **Login** | The student's **email** (preferred) or full name |
| **Password** | Set by the operator when the student is created |

1. Sign in as an operator.
2. Go to **Students** → **Add Student** (or **Import Excel**).
3. Fill the form — the password is generated and editable. For an import, one temporary password is generated for the whole batch and printed in the import summary.
4. Log in at `/login` with that student's email or full name + password.

Note: an account marked **Blocked** cannot log in even with the correct credentials — it sees "Access has been blocked by the center." With a wrong password the generic error is shown instead.

## Quick Reference

All roles use the same page: **http://localhost:5173/login**

| Role | Username | Password |
|---|---|---|
| Admin/Operator | Email linked in `public.operators` | Supabase Auth password |
| Teacher | Email, else full name (case-insensitive) | Generated at creation, editable |
| Student | Email, else full name (case-insensitive) | Generated at creation, editable |
