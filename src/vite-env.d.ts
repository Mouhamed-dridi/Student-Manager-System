/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SUPABASE_URL: string;
  /** Legacy anon key format (eyJ…). */
  readonly VITE_SUPABASE_ANON_KEY?: string;
  /** New publishable key format (sb_publishable_…). Either one works. */
  readonly VITE_SUPABASE_PUBLISHABLE_KEY?: string;
  /**
   * `auth` switches the SPA to Supabase Auth (see src/lib/auth.ts). Anything
   * else, including unset, keeps the legacy cookie login.
   */
  readonly VITE_AUTH_MODE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
