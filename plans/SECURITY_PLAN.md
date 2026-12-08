# Security Fix Plan — jwt-pizza-service

Source: pen-test report of 2026-12-05 (attacks 1–4). Two attacks were **successful**
(Attack 2: order price tampering; Attack 4: empty-password admin login). The other two
were unsuccessful; this plan fixes the successful ones and adds preventive hardening
for the unsuccessful ones so they cannot regress.

All fixes must keep `bun run test` (vitest), `bun run lint` (biome), and CI green.

---

## Step 1 — Fix Attack 2: server-side price authority (Broken Access Control)

**Bug:** `validateOrderPayload` (src/validate.js) ignores `item.price` and
`item.description`; `DB.addDinerOrder` (src/database/database.js) inserts the
client-supplied price into `orderItem`; `createOrder` in
src/routes/orderRouter.js totals revenue from payload prices. A diner can
order at any price they choose, including negative prices, and the service
pays them.

1. In `src/validate.js`, extend `validateOrderPayload`:
   - For each item, require `menuId` (already checked) and reject items that
     carry `price` or `description` fields, OR (softer option) validate
     `item.price` as `Number.isFinite(price) && price >= 0` but note the
     server will ignore it anyway. Prefer rejecting the fields outright —
     the payload should only carry `menuId`.
   - Keep the existing `franchiseId`/`storeId` positive-integer checks.
2. In `src/database/database.js`, rewrite `addDinerOrder`:
   - For each item, look up the canonical menu row by `item.menuId`:
     `SELECT id, title, description, price FROM menu WHERE id=?` (use the
     existing `query`/`getID` helpers).
   - Insert `orderItem` with the **DB-sourced** `price` and `description`,
     ignoring anything in the payload.
   - Return the order with items carrying DB prices (so the response, the
     factory request body, and metrics all use server-side prices).
3. In `src/routes/orderRouter.js`, `createOrder`:
   - The `price` reduce now sums DB-sourced item prices automatically (the
     returned `order` items carry DB prices) — no change needed beyond
     confirming this, but add a comment noting prices come from the menu DB.
4. Regression tests in `src/tests/routes/orderRouter.test.js`:
   - POST an order with a tampered `price` (e.g. `0.0001` or `-1000` for a
     menu item priced at 0.05) and assert the stored/returned price equals
     the menu price and that the tampered payload is rejected (400) if you
     chose the "reject fields" option.
   - POST an order missing `items`/`menuId` and assert 400.
5. Manual verification: run the service locally (`cd src && bun index.js`)
   and curl a tampered-price order against `localhost:3000/api/order`;
   confirm the response price matches the menu price.

## Step 2 — Fix Attack 4: empty-password login bypass (Authentication Failures)

**Bug:** `DB.getUser` (src/database/database.js) uses
`if (!user || (password && !(await bcrypt.compare(password, user.password)))` —
an empty string password is falsy, so the bcrypt compare is skipped and
login succeeds for **any** user with no password. The login PUT in
`src/routes/authRouter.js` also lacks a required-fields check. There is no
rate limiting, so brute force is unrestricted.

1. In `src/database/database.js`, fix `getUser`:
   - Require `password` to be present; if missing/empty, throw
     `StatusCodeError("unknown user", 401)` (401, not 404 — auth failure).
   - Always run `bcrypt.compare` when the user exists; remove the
     `password &&` guard so empty passwords can never bypass it.
   - Check `src/tests/routes/authRouter.test.js` and
     `src/tests/routes/userRouter.test.js` for assertions on the current
     404/"unknown user" behavior; update them to the new status/message.
2. In `src/routes/authRouter.js`, login PUT:
   - Add the same required-fields check registration has: reject bodies
     missing `email` or `password` with 400 before calling `DB.getUser`.
3. Brute-force protection (keep it simple and self-contained):
   - Add an in-memory login-failure limiter in `src/routes/authRouter.js`:
     a `Map` keyed by `email` (and/or IP) counting failed `bcrypt.compare`
     attempts; after N failures (suggest 5) within a window (suggest 15
     min), return HTTP 429/"locked out" instead of attempting login. Reset
     the counter on successful login.
   - Alternatively (heavier): persist a failure counter/lockout timestamp in
     the DB. Pick one approach and document it in README.md.
   - Note: `DB.updateUser` ends with `getUser(email, password)` — the
     getUser fix automatically closes that path too.
4. Regression tests in `src/tests/routes/authRouter.test.js`:
   - PUT `/api/auth` with `{"email":"a@jwt.com","password":""}` and expect
     401 (not a token).
   - PUT `/api/auth` with missing `password` → 400.
   - A test that hammers the login endpoint past the failure threshold and
     asserts the lockout response.
5. Manual verification: curl `PUT localhost:3000/api/auth` with an empty
   password for `a@jwt.com`; confirm no token is returned.

## Step 3 — Preventive hardening for Attack 1 (JWT spoofing, already safe)

**Status: done.** `setAuth` now signs with `expiresIn: "1h"` and `setAuthUser`
verifies with `algorithms: ["HS256"]`. Regression test asserts the issued
header algorithm and a 3600s `exp - iat`. Secrets hygiene (the optional half of
this step) is deliberately still open.

`setAuthUser` correctly uses `jwt.verify`, so spoofing fails. Add these to
keep it that way:

1. `src/routes/authRouter.js`:
   - `jwt.sign(user, config.jwtSecret, { expiresIn: "1h" })` — tokens now
     expire, limiting stolen/long-lived tokens.
   - `jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] })` —
     pins the algorithm so HS256-only spoofing cannot slide into another
     algorithm.
2. Secrets hygiene (optional, related to supply chain): `src/config.js`
   hardcodes `jwtSecret`, DB credentials, and Grafana/factory API keys in
   source. CI already injects `JWT_SECRET` via GitHub secrets (see
   `.github/workflows/ci.yml`); consider reading secrets from `process.env`
   with sane defaults for local dev, and updating `README.md`/`AGENTS.md`
   accordingly. Do this carefully so CI and the deploy path
   (`deployService.sh`, `Containerfile`) keep working.

## Step 4 — Preventive hardening for Attack 3 (supply chain, already patched)

**Status: done.** Note the version differs from the text below: the dependency
upgrade in Step 3 moved `jsonwebtoken` to 9.0.3, which requires `jws: ^4.0.1`,
so the lockfile now resolves `jws` to **4.0.1** rather than 3.2.3. Per
CVE-2025-65945 the vulnerable versions are `< 3.2.3` **and exactly `4.0.0`**, so
the override pins `^4.0.1` (a literal `^3.2.3` override would have forced a
downgrade outside `jsonwebtoken`'s range). CI runs
`bun audit --audit-level=high`, and README.md documents the requirement.

`bun.lock` resolves `jws` to **3.2.3** (the patched version of
GHSA-869p-cjfg-cm3x), so the vulnerability is neutralized. Lock it in:

1. Add an override in `package.json` so future resolutions cannot regress:
   `"overrides": { "jws": "^3.2.3" }` (bun honors overrides), then
   `bun install` and confirm `bun.lock` still pins jws@3.2.3.
2. Add a dependency-audit step to `.github/workflows/ci.yml`
   (e.g. `npm audit --audit-level=high`, or configure `bun pm scan` with a
   scanner in `bunfig.toml` if you prefer bun-native scanning). Fail CI on
   high-severity advisories.
3. Document in README.md/AGENTS.md that jws ≥ 3.2.3 is required and why
   (the GHSA-869p-cjfg-cm3x improper-HMAC-verification advisory).

## Step 5 — Verification and re-test

1. `bun run test` (vitest) — all suites green, including new regression
   tests; `bun run test:coverage` keeps coverage above the CI threshold
   (80% lines).
2. `bun run lint` / `bunx biome ci .` — clean.
3. Manual re-test of the two successful attacks against the deployed
   service (`deployService.sh` / Containerfile, target pizza.tychart.com):
   - Attack 2: tampered/negative order price → order fulfilled at menu
     price (severity 0).
   - Attack 4: empty-password login → 401, no token (severity 0).
4. Commit and push; confirm CI passes (lint + tests + coverage badge).

## Notes for the executing agent

- Do **not** touch `orderRouter`'s chaos endpoint or `validateMenuItem` —
  both are already correctly guarded (admin-only; price ≥ 0).
- `DB.getOrders`/`getFranchise` revenue queries read `orderItem.price` from
  the DB, so fixing `addDinerOrder` automatically fixes franchise revenue
  reporting too.
- Keep changes minimal and consistent with existing style (asyncHandler,
  StatusCodeError, parameterized SQL via `DB.query`).
