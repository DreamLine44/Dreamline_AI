# Audit of Batch 1 and resolution (Batch 1.5)

| # | Finding | How it was confirmed | Resolution |
|---|---------|----------------------|------------|
| 1 | Production 500 responses returned `error.message` (e.g. database host and user) | Forced an error in production mode | Generic message for anything not authored as an `AppError`; details only in server logs |
| 2 | `.env.example` placeholder secret passed the length check | App started in production with it | Placeholder/repetition checks; example file now has an empty secret and a generator command |
| 3 | Bad JSON / oversized body returned `INTERNAL_ERROR` and echoed parser text | Sent both requests | Mapped to 400 `INVALID_JSON` / 413 `PAYLOAD_TOO_LARGE` |
| 4 | `PORT=abc`, `BCRYPT_ROUNDS=abc` silently became `NaN` | Ran config with bad values | Strict integer parsing with ranges |
| 5 | bcrypt ignored characters after byte 72 while validation allowed 128 characters | Two passwords differing after byte 72 both matched | Limit is now 72 bytes, enforced at sign-up and login |
| 6 | Auth middleware never checked the account; role came from the token | Code reading + unit tests | Account loaded on every request; disabled/deleted rejected; role from the database |
| 7 | Login timing differed for unknown emails (no bcrypt step) | Code reading; verified fixed by live timing | Dummy-hash comparison, precomputed at start-up |
| 8 | Only a global per-IP limit; no trust-proxy handling | Code reading; proxy test | Login limits per IP+email and per IP; `TRUST_PROXY` setting |
| 9 | JWT algorithm not pinned | Code reading | HS256 pinned for signing and verification; HS512 token test |
| 10 | No `uncaughtException` handler; exit code 0 after failures | Code reading | Handlers added; exit code 1 verified |
| 11 | Check-then-insert registration race | Code reading | Insert-only with unique-index duplicate handling; 8-way concurrent test |
| 12 | Request logs were `morgan` strings wrapped in JSON, including query strings | Code reading | Structured logger, query strings never logged; `morgan` and unused `cookie-parser` removed |
| 13 | Database outage meant 10 s hangs then HTTP 500; readiness lagged recovery | Stopped and restarted MongoDB under a running server | Fail-fast 503 (5 s, configurable); readiness pings the database |
| 14 | No lockfile; `npm run check` only checked two files | Inspection | `package-lock.json` added; check script covers every file |

Not changed on purpose (see Known limitations): email enumeration on sign-up, refresh tokens,
major dependency upgrades (Express 5, Mongoose 9).
