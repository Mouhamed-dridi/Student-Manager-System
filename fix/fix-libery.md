Inspect the actual files in this repository first (`package.json`, `vite.config.ts`, `src/main.tsx`, `src/App.tsx`, and any files importing `xlsx`, `jspdf`, `jspdf-autotable`, `recharts`, `jszip`, or `@supabase/ssr`). Do NOT guess or rewrite the app blindly—list what you find and apply safe, incremental fixes.

Tasks to Execute:

1. Clean up unused or misplaced dependencies:
   - Check actual imports across `src/` for packages like `@supabase/ssr`, `jszip`, and `shadcn` (CLI). Remove genuinely unused packages or move CLI/dev-only tools out of runtime `dependencies` into `devDependencies` where appropriate, updating `package.json` cleanly.
2. Reduce risks around `xlsx` and spreadsheet import/export:
   - Isolate spreadsheet import/export behind a dedicated helper module so raw spreadsheet parsing is not scattered across UI components.
   - Replace `xlsx` with a safer/maintained spreadsheet library or hardened parsing/validation wrapper (checking file extension/MIME/size, limiting rows/columns, sanitizing cell values, and avoiding unsafe object-prototype mutations on parsed input).
3. Lazy-load heavy views and export/chart libraries:
   - Use `React.lazy` and `Suspense` (with a clean loading fallback) for secondary/heavy portal views or modals instead of eagerly bundling everything into the initial entry chunk.
   - Dynamically import (`await import(...)`) heavy export and chart helpers (`xlsx`/spreadsheet export, `jspdf`/`jspdf-autotable`, `recharts`) only when the user opens a chart or triggers an export/print action.
4. Configure Vite chunk splitting (`vite.config.ts`):
   - Configure `build.rollupOptions.output` (such as `manualChunks` or clean vendor chunk grouping) in `vite.config.ts` to separate large third-party bundles and shrink the single large main JS chunk.

Rules & Verification:

- Keep all existing routes, portals (operator, teacher, student), Excel import/export workflows, PDF receipts/attendance tickets, and dashboard charts working.
- After making changes, run `npm run lint`, `npx tsc -b`, and `npm run build`, and report the before/after build output and chunk sizes.
