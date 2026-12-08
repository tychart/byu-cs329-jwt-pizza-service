# 🍕 jwt-pizza-service

![Coverage badge](https://pizza-factory.cs329.click/api/badge/tychart/jwtpizzaservicecoverage)

Backend service for making JWT pizzas. This service tracks users and franchises and orders pizzas. All order requests are passed to the JWT Pizza Factory where the pizzas are made.

JWTs are used for authentication objects.


In AWS, I chose to move to Fargate Spot instead of Fargate On-demand to save on price, this is the command to change it back:
```bash
aws ecs update-service --cluster jwt-pizza-service --service jwt-pizza-service \
  --launch-type FARGATE --force-new-deployment
```

## Local development (Fedora 44)

Everything runs natively on your machine except MySQL, which runs in a Podman container. The complete stack is:

```
MySQL (Podman, :3306)  →  this service (Bun, :3000)  →  JWT Pizza frontend (Vite, :5173)
```

### 1. Install prerequisites

```sh
sudo dnf install -y git curl jq nodejs podman podman-compose
curl -fsSL https://bun.sh/install | bash
# then reopen your terminal (or run: source ~/.bashrc)
```

| Tool | Why |
| --- | --- |
| `bun` | Package manager, task runner, and runtime — use it for everything |
| `nodejs` | Required only because Vitest runs on Node; run it through Bun |
| `podman` + `podman-compose` | Runs MySQL |
| `curl` + `jq` | Used by `generatePizzaData.sh` |

> **Bun first.** Use `bun` / `bunx` for installing and running everything (`bun install`, `bun run start`, `bun run test`). Vitest is the one Node-bound piece: `bun run test` delegates to Node for it. Always use `bun run test` (not `bun test`, which would invoke Bun's own test runner) and don't add `--bun`: forcing Vitest onto Bun returns silently wrong coverage numbers.

Verify:

```sh
bun --version && node --version && podman --version
```

### 2. Start MySQL in Podman

The test suite auto-starts the container from `~/programs/containers/mysql`, so create it exactly there.

```sh
mkdir -p ~/programs/containers/mysql/init
```

Create `~/programs/containers/mysql/compose.yml`:

```yaml
services:
  mysql-db:
    image: docker.io/library/mysql:8.4
    container_name: mysql_podman
    restart: always
    ports:
      - "3306:3306"
    environment:
      MYSQL_ROOT_PASSWORD: my-strong-root-password
      MYSQL_DATABASE: my_database
      MYSQL_USER: my_user
      MYSQL_PASSWORD: my_user_password
    volumes:
      # The :Z flag resolves SELinux permission errors common in Podman
      - mysql_data:/var/lib/mysql:Z
      # Grants needed by the pizza service (it creates the `pizza` db itself).
      # Only executes when mysql_data is empty (i.e. after `podman compose down -v`).
      - ./init:/docker-entrypoint-initdb.d:Z,ro
    healthcheck:
      test: ["CMD", "mysqladmin", "ping", "-h", "localhost", "-u", "my_user", "-pmy_user_password"]
      interval: 2s      # How often to run the check
      timeout: 2s       # How long to wait for a response before failing
      retries: 10       # Try up to 10 times before declaring the container unhealthy
      start_period: 5s  # Give the DB 5 seconds to boot before checking

volumes:
  mysql_data:
```

Create `~/programs/containers/mysql/init/01-pizza-grants.sql`:

```sql
-- Runs once, on first initialization of an empty data dir.
-- The service creates the `pizza` database itself, so my_user needs rights on it.
GRANT ALL PRIVILEGES ON `pizza`.* TO 'my_user'@'%';
FLUSH PRIVILEGES;
```

Start MySQL and wait until it is healthy:

```sh
cd ~/programs/containers/mysql
podman compose up -d

until [ "$(podman inspect --format '{{.State.Health.Status}}' mysql_podman 2>/dev/null)" = "healthy" ]; do
  sleep 1
done
echo "MySQL is ready on localhost:3306"
```

Useful container commands:

```sh
podman compose logs -f                             # follow logs
podman compose down                                # stop the database
podman compose down -v && podman compose up -d     # wipe data and recreate
```

### 3. Clone, install, and configure

```sh
git clone git@github.com:tychart/byu-cs329-jwt-pizza-service.git
cd byu-cs329-jwt-pizza-service
bun install
```

Create `.env` (gitignored):

```sh
echo "RUN_LOCAL_CONTAINERS=true" > .env
```

With this set, `bun run test` will start the MySQL container automatically.

Create `src/config.js` (gitignored) and match it to the container:

```js
module.exports = {
  // Any long random string. Generate one with: openssl rand -hex 16
  jwtSecret: 'change-me-to-a-random-string',
  db: {
    connection: {
      host: '127.0.0.1',
      user: 'my_user',
      password: 'my_user_password',
      database: 'pizza',
      connectTimeout: 120000,
      // MySQL 8 authenticates with caching_sha2_password and asks for its RSA
      // key on the first login. mysql2 3.26 refuses that over a plaintext link
      // unless allowed, failing with PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED. Loopback
      // has no network path to intercept, so allow it here; use `ssl` or a
      // pinned `serverPublicKey` for any remote database.
      allowPublicKeyRetrieval: true,
    },
    listPerPage: 10,
  },
  factory: {
    url: 'https://pizza-factory.cs329.click',
    apiKey: 'your-factory-api-key',
  },
};
```

`db` matches the container. `factory.apiKey` is only needed for pizza verification; use the key from your course materials.

### 4. Run the service and seed data

```sh
bun run start        # http://localhost:3000
```

The service creates the `pizza` database and all of its tables on first start.

In a second terminal, create the admin user and load the demo data:

```sh
bun src/init.js admin a@jwt.com admin
./generatePizzaData.sh http://localhost:3000
```

Seeded accounts:

| Email | Password | Role |
| --- | --- | --- |
| a@jwt.com | admin | admin |
| d@jwt.com | diner | diner |
| f@jwt.com | franchisee | franchisee |

### 5. Run the tests

```sh
bun run test            # Vitest (auto-starts MySQL if .env has RUN_LOCAL_CONTAINERS=true)
bun run test:watch      # Vitest in watch mode
bun run test:coverage   # Vitest with coverage -> coverage/coverage-summary.json
bun run lint            # Biome check (lint + format + imports)
```

> Vitest exposes Jest's globals (`test`, `expect`, `beforeAll`, ...), so test files need no imports. Its mocking API is `vi` (`vi.fn()`, `vi.mock()`, `vi.spyOn()`), not `jest`.

CI runs `bun run test:coverage`, so the coverage badge reflects the latest run and the configured thresholds fail the build.

## Deployment

In order for the server to work correctly it must be configured by providing a `config.js` file.

```js
module.exports =  {
    // Your JWT secret can be any random string you would like. It just needs to be secret.
   jwtSecret: 'yourjwtsecrethere',
   db: {
   connection: {
      host: '127.0.0.1',
      user: 'root',
      password: 'yourpasswordhere',
      database: 'pizza',
      connectTimeout: 120000,
   },
   listPerPage: 10,
   },
   factory: {
   url: 'https://pizza-factory.cs329.click',
   apiKey: 'yourapikeyhere',
   },
};
```

## Logging

Structured logs are pushed to Grafana Cloud Loki (`/loki/api/v1/push`) by
`src/logger.js`. Logging is configured with the same shape as `metrics`:

```js
logging: {
  source: 'jwt-pizza-service', // use jwt-pizza-service-dev locally
  endpointUrl: 'https://logs-prod-042.grafana.net/loki/api/v1/push',
  accountId: '1234567', // the user id from the Grafana access policy token
  apiKey: 'glc_...',    // the token itself
},
```

If `logging` is missing or incomplete the logger is a no-op, so the service
still runs without Grafana credentials.

Events are buffered and sent in batches once per second (and flushed during a
graceful shutdown), so requests never wait on Grafana. Each line is JSON with
the labels `source`, `type` (`http`, `database`, `factory`, `exception`,
`system`), and `level` (`info`, `warn`, `error`):

| Event | What it contains |
| --- | --- |
| `http` | method, path, status code, duration, whether an `Authorization` header was present, authenticated user, request body, response body |
| `database` | SQL, bound parameters, duration, row count, authenticated user |
| `factory` | factory URL, request body, response body, status code, duration, authenticated user, errors |
| `exception` | unhandled errors that reach the Express error handler or the process handlers, including the stack |

Passwords, JWTs, authorization headers, API keys, bcrypt hashes, and SQL
credential literals are redacted before anything is sent. Long values and
bodies are truncated.

### CI secrets

The pipeline writes `src/config.js` for both jobs, so the repository needs
these GitHub Actions secrets in addition to the metrics ones:

| Secret | Value |
| --- | --- |
| `LOGGING_ENDPOINT_URL` | Loki push URL, e.g. `https://logs-prod-042.grafana.net/loki/api/v1/push` |
| `LOGGING_ACCOUNT_ID` | Grafana Cloud user/instance id |
| `LOGGING_API_KEY` | Grafana Cloud access policy token (`glc_...`) |

Production uses the `jwt-pizza-service` source and CI tests use
`jwt-pizza-service-test`.

### Dashboard

`grafana/deliverable9dashboard.json` contains the logging dashboard (all
events, HTTP requests/errors, database queries, factory calls, exceptions, and
volume/status charts). Import it into Grafana, choose the Loki datasource and
the `source`, then use **Share → Public dashboard** to publish it. The local
test account is selected by setting the `source` variable to
`jwt-pizza-service-dev`. Use `./scripts/generatePizzaTraffic.sh <host>` to
produce traffic while validating the panels.

## Dependency security

`package.json` pins `jws` to `^4.0.1` through `overrides`. CVE-2025-65945
(GHSA-869p-cjfg-cm3x, high) is an improper HMAC signature verification in
`jws`: versions below `3.2.3` and exactly `4.0.0` are affected, while `3.2.3`
and `4.0.1` upward are patched. `jsonwebtoken` is the only consumer of `jws`,
and the override stops a future resolution from reinstating a vulnerable build
even if a dependency's own range would allow one.

CI runs `bun audit --audit-level=high` before linting and fails the build on a
high or critical advisory, so a vulnerable dependency cannot reach a deploy.
Run the same check locally with `bun audit`.

## Error responses

Every failure is shaped by `src/errorHandler.js`, which is the single place that
decides what a client learns:

| Failure | Status | Body |
| --- | --- | --- |
| `StatusCodeError` raised by our own checks | its own code | its message, e.g. `{"message":"unknown user"}` |
| `express.json()` failure | 400 / 413 | `invalid JSON body`, `request body too large` |
| anything else (database, bugs, dependencies) | 500 | `internal server error` |

Stack traces, SQL text, and driver messages are logged, never returned. Each
response carries an `X-Request-Id` header, and error bodies repeat it as
`requestId`; the same value labels the structured log entry, so a user report
can be traced without exposing internals. An upstream proxy may supply
`X-Request-Id`, but values that do not match `[A-Za-z0-9._-]{8,128}` are
replaced with a fresh UUID so client input never reaches the logs verbatim.

## Endpoints

You can get the documentation for all endpoints by making the following request.

```sh
curl localhost:3000/api/docs
```

### Login protection

Login (PUT `/api/auth`) requires `email` and `password` — a body missing either
is rejected with 400 before the database is touched. `DB.getUser` also rejects
missing/empty passwords with 401, so an empty password can never bypass the
`bcrypt` check (Attack 4). Brute force is limited by an in-memory failure
counter keyed by email in `src/routes/authRouter.js`: 5 failed password checks
lock the email out with 429 "locked out", and each further failure doubles the
lockout duration (30s at the threshold, then 1m, 2m, … capped at 1 hour) until
the 15-minute streak window expires. A successful login resets the counter.

## Development notes

Nodemon is assumed to be installed globally so that you can have hot reloading when debugging.

```sh
bun add -g nodemon
```
