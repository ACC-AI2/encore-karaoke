# Contributing

Bug reports, fixes and small features are welcome. For anything large, [open an issue](https://github.com/ACC-AI2/encore-karaoke/issues) first so we can agree on the shape before you write it. Security problems: see [SECURITY.md](SECURITY.md).

## Before you open a pull request

You need Node 24, pnpm (via corepack) and `psql` on your PATH (the database tests start an embedded Postgres and use it). No Docker and no Supabase project are needed for the main test suites.

```bash
pnpm install
pnpm typecheck        # Next route types, then tsc --noEmit
pnpm lint             # ESLint
pnpm test             # unit tests (jsdom) and SQL tests (PGlite and an embedded Postgres 17); no network
pnpm format:check     # Prettier (docs/ is excluded on purpose)
pnpm test:e2e         # Playwright (Chromium), against a dev server it starts on 127.0.0.1
```

- `pnpm test:e2e` reuses a dev server already listening on `ENCORE_PORT` (from the environment, then `.env.local`; default 4001), or starts one on 127.0.0.1. The party tests run on the in-browser mock, so they need no backend. The admin tests need the Supabase keys in `.env.local` and skip without them; they sign in with `E2E_ADMIN_USER` / `E2E_ADMIN_PASSWORD`, else `.data/e2e-admin.json` (`{"user","password"}`), else `admin` / `admin`, which only a server Playwright started itself accepts. `e2e/admin-account.spec.ts` changes that server's password and restores it; it runs last, on its own.
- `pnpm test:integration` is opt-in: it runs against a **real** Supabase project from `.env.local`, creating and deleting test users, rooms and library rows. Use a project you don't mind writing to. `ENCORE_IT_ANON=1`, `ENCORE_IT_YOUTUBE_SEARCH=1` (one live search) and `ENCORE_IT_APP_URL` adjust it.
- `ENCORE_PERF_TESTS=1` turns on the wall-clock limits in the search tests.

Put new tests next to the code (`*.test.ts(x)`), SQL tests in `supabase/tests/`, browser tests in `e2e/`.

## Conventions that matter

- **Next.js 16 with `cacheComponents` on.** It is newer than most tutorials and has rules of its own. Read the version-matched docs in `node_modules/next/dist/docs/` before using a Next API from memory. Route `params` must be read inside `<Suspense>`.
- **Every client is untrusted.** Guests sign in anonymously and anyone can be a room's TV. Client writes go only through `security definer` Postgres functions that check the caller; no client action may change shared catalogue state; anything that spends YouTube quota is capped; your own files are home-network and allowed-screen only.
- **UI code talks to `src/lib/room/` only, never to Supabase directly.** The contract is `src/lib/room/types.ts`; the in-browser mock implements it too, which is how screens are built and tested without a backend. A change to the contract needs both clients updated.
- **The database changes only through migrations** in `supabase/migrations/` (plain SQL, applied in filename order by `supabase/apply.sh`). Never edit an applied migration; add a new one, with a matching down file in `supabase/rollbacks/` and tests. See [supabase/README.md](supabase/README.md).
- **Environment values** are read through `src/lib/env.ts` (public) and `src/lib/env.server.ts` (server only). A new variable goes into `.env.example` with a one-line explanation. A malformed value must fail with the variable's name, never its value.
- **If the worker or the lighting bridge is down, the party must still work.**
- **Nothing is drawn over a playing YouTube video** (YouTube's embed rules). Queue, reactions and theme art sit beside it.
- **Docs:** `docs/` is excluded from Prettier on purpose. If you change behaviour, setup or an environment variable, update the guide that describes it and `CHANGELOG.md`.
- Keep commits small, with a message that says what changed and why.
