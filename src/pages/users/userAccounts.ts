export type AccountKind = "students" | "teachers";

// Login passwords are no longer hardcoded defaults. Every new account gets a
// fresh random password that the operator can read on screen and hand over; the
// `legacy_login()` RPC compares it on the server and the SPA never selects the
// plaintext column.
//
// There is no operator account kind: operators live in `public.operators` and
// always sign in through Supabase Auth (see
// supabase/operators-auth-migration.sql).

// No 0/O, 1/l/I: these passwords get read off a screen and typed by hand.
const PASSWORD_ALPHABET =
  "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const PASSWORD_LENGTH = 12;

/** A random login password (12 chars, no ambiguous glyphs). */
export function generatePassword(length: number = PASSWORD_LENGTH): string {
  const bytes = new Uint32Array(length);
  crypto.getRandomValues(bytes);
  let password = "";
  for (let i = 0; i < length; i += 1) {
    password += PASSWORD_ALPHABET[bytes[i] % PASSWORD_ALPHABET.length];
  }
  return password;
}
