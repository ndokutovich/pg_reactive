import { Command } from "commander";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join, basename, dirname } from "node:path";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import chalk from "chalk";
import { generateJwtSecret, generateApiKey, randomHex } from "../lib/crypto.js";

// Bootstrap core is the security-critical part of the migration —
// roles, schemas, auth tables, RLS, default-deny grants, function-
// execute revoke. It lives in cli/templates/bootstrap-core.sql,
// which is generated from docker/init.sql by
// scripts/sync-cli-bootstrap.mjs. SoT lives in docker/init.sql;
// CI fails on drift. Round-31 Tier 2.3.
const __dirname = dirname(fileURLToPath(import.meta.url));
const BOOTSTRAP_CORE_PATH = resolve(__dirname, "..", "..", "templates", "bootstrap-core.sql");

function readBootstrapCore(): string {
  try {
    return readFileSync(BOOTSTRAP_CORE_PATH, "utf-8");
  } catch (e) {
    throw new Error(
      `cli/templates/bootstrap-core.sql is missing — was the package built? ` +
      `(expected at ${BOOTSTRAP_CORE_PATH}). Run \`node scripts/sync-cli-bootstrap.mjs\` ` +
      `or rebuild the cli package.`,
    );
  }
}

const DEFAULT_DB_PORT = 15432;
const DEFAULT_PROXY_PORT = 8080;
const DEFAULT_DB_NAME = "app";

export function registerInitCommand(program: Command): void {
  program
    .command("init <name>")
    .description("Create a new pgStack project")
    .option("-d, --dir <path>", "Parent directory", ".")
    .action(async (name: string, opts: { dir: string }) => {
      const projectDir = resolve(opts.dir, name);

      if (existsSync(projectDir)) {
        console.error(chalk.red(`Directory "${name}" already exists.`));
        process.exit(1);
      }

      const projectName = basename(projectDir);
      console.log(chalk.blue(`Creating pgStack project: ${projectName}`));

      // Create directories
      await mkdir(resolve(projectDir, "migrations"), { recursive: true });
      await mkdir(resolve(projectDir, "types"), { recursive: true });
      await mkdir(resolve(projectDir, "public"), { recursive: true });

      // Generate secrets
      const jwtSecret = generateJwtSecret();
      const anonKey = generateApiKey();
      const serviceRoleKey = generateApiKey();
      // Login passwords for the two powerless proxy roles (not the superuser),
      // split so a data-plane compromise can't reach service_role (finding 6).
      // Hex so they are URL-safe in the DSNs.
      const authenticatorPassword = randomHex(24);
      const authenticatorAdminPassword = randomHex(24);

      // Write docker-compose.yml
      await writeFile(
        join(projectDir, "docker-compose.yml"),
        generateDockerCompose()
      );

      // Write .env
      await writeFile(
        join(projectDir, ".env"),
        generateEnv({ jwtSecret, anonKey, serviceRoleKey, authenticatorPassword, authenticatorAdminPassword })
      );

      // Write .env.example (without secrets)
      await writeFile(
        join(projectDir, ".env.example"),
        generateEnvExample()
      );

      // Write pgstack.config.json
      await writeFile(
        join(projectDir, "pgstack.config.json"),
        JSON.stringify(
          {
            projectName,
            dbPort: DEFAULT_DB_PORT,
            proxyPort: DEFAULT_PROXY_PORT,
            pgVersion: "16",
            schemas: ["public"],
          },
          null,
          2
        ) + "\n"
      );

      // Write .gitignore
      await writeFile(
        join(projectDir, ".gitignore"),
        generateGitignore()
      );

      // Write bootstrap migration
      await writeFile(
        join(projectDir, "migrations", "00000000000000_pgstack_init.sql"),
        generateBootstrapMigration()
      );

      // Write seed.sql
      await writeFile(
        join(projectDir, "seed.sql"),
        generateSeed()
      );

      // Write public/index.html starter page
      await writeFile(
        join(projectDir, "public", "index.html"),
        generateStarterPage(projectName)
      );

      // Agent-facing instructions. The knowledge that makes this stack easy to
      // use correctly — the privileged subscribe wrapper, restore after a
      // restart, what silence means — is not guessable from the API surface.
      await writeFile(
        join(projectDir, "CLAUDE.md"),
        generateClaudeMd(projectName)
      );
      const skillsSrc = resolve(__dirname, "..", "..", "templates", "skills");
      if (existsSync(skillsSrc)) {
        for (const skill of readdirSync(skillsSrc)) {
          const src = join(skillsSrc, skill, "SKILL.md");
          if (!existsSync(src)) continue;
          const dest = join(projectDir, ".claude", "skills", skill);
          await mkdir(dest, { recursive: true });
          await writeFile(join(dest, "SKILL.md"), readFileSync(src, "utf-8"));
        }
      }

      console.log(chalk.green("\nProject created successfully!\n"));
      console.log("Next steps:");
      console.log(chalk.cyan(`  cd ${name}`));
      console.log(chalk.cyan("  npx pgstack dev"));
      console.log(chalk.cyan("  npx pgstack migration run"));
      console.log();
      console.log(`Your app:   ${chalk.yellow(`http://127.0.0.1:${DEFAULT_PROXY_PORT}/`)}`);
      console.log(`REST API:   ${chalk.yellow(`http://127.0.0.1:${DEFAULT_PROXY_PORT}/rest/v1/`)}`);
      console.log(`WebSocket:  ${chalk.yellow(`ws://127.0.0.1:${DEFAULT_PROXY_PORT}/ws/`)}`);
      console.log(`Health:     ${chalk.yellow(`http://127.0.0.1:${DEFAULT_PROXY_PORT}/health`)}`);
    });
}

function generateDockerCompose(): string {
  return `services:
  db:
    # Ships PostgreSQL 16 + the pg_reactive extension; a stock postgres
    # image FATALs on shared_preload_libraries=pg_reactive below.
    image: ghcr.io/ndokutovich/pgstack-postgres:latest
    ports:
      - "\${PG_PORT:-${DEFAULT_DB_PORT}}:5432"
    environment:
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:-postgres}
      POSTGRES_DB: \${POSTGRES_DB:-${DEFAULT_DB_NAME}}
      # The image's 20-authenticator-login.sh makes the two powerless proxy
      # roles LOGIN-able: 'authenticator' (data) + 'authenticator_admin' (admin,
      # member of service_role), split so a data-plane compromise can't escalate.
      # Must match the proxy DSNs below.
      AUTHENTICATOR_PASSWORD: \${AUTHENTICATOR_PASSWORD:?AUTHENTICATOR_PASSWORD required in .env}
      AUTHENTICATOR_ADMIN_PASSWORD: \${AUTHENTICATOR_ADMIN_PASSWORD:?AUTHENTICATOR_ADMIN_PASSWORD required in .env}
    volumes:
      - pgdata:/var/lib/postgresql/data
    command: >
      postgres
      -c shared_preload_libraries=pg_reactive
      -c pg_reactive.max_subscriptions=1024
      -c log_min_messages=warning
    healthcheck:
      test: pg_isready -U postgres
      interval: 2s
      timeout: 5s
      retries: 15

  proxy:
    image: ghcr.io/ndokutovich/pgstack-proxy:latest
    ports:
      - "\${PROXY_PORT:-${DEFAULT_PROXY_PORT}}:${DEFAULT_PROXY_PORT}"
    environment:
      # Connect as the powerless 'authenticator' role (NOT the superuser): the
      # proxy SET ROLEs per request, so a compromise cannot bypass RLS by
      # default, COPY ... FROM PROGRAM, drop the database, or read pg_authid.
      DATABASE_URL: postgres://authenticator:\${AUTHENTICATOR_PASSWORD}@db:5432/\${POSTGRES_DB:-${DEFAULT_DB_NAME}}
      # Admin pool: separate login role (member of service_role) so a data-plane
      # compromise can't escalate (finding 6).
      ADMIN_DATABASE_URL: postgres://authenticator_admin:\${AUTHENTICATOR_ADMIN_PASSWORD}@db:5432/\${POSTGRES_DB:-${DEFAULT_DB_NAME}}
      JWT_SECRET: \${JWT_SECRET}
      ANON_KEY: \${ANON_KEY}
      SERVICE_ROLE_KEY: \${SERVICE_ROLE_KEY}
      LISTEN_ADDR: 0.0.0.0:${DEFAULT_PROXY_PORT}
      PUBLIC_DIR: /public
    volumes:
      - ./public:/public:ro
    depends_on:
      db:
        condition: service_healthy

volumes:
  pgdata:
`;
}

function generateEnv(keys: {
  jwtSecret: string;
  anonKey: string;
  serviceRoleKey: string;
  authenticatorPassword: string;
  authenticatorAdminPassword: string;
}): string {
  return `# pgStack Environment
# Generated — do NOT commit this file

# PostgreSQL
POSTGRES_PASSWORD=postgres
POSTGRES_DB=${DEFAULT_DB_NAME}
PG_PORT=${DEFAULT_DB_PORT}

# Login passwords for the two powerless proxy roles (not the superuser), split
# so a data-plane compromise can't reach service_role. Used by the db and proxy
# services in docker-compose.yml. URL-safe.
#   AUTHENTICATOR_PASSWORD        — data plane (anon/authenticated)
#   AUTHENTICATOR_ADMIN_PASSWORD  — admin plane (service_role)
AUTHENTICATOR_PASSWORD=${keys.authenticatorPassword}
AUTHENTICATOR_ADMIN_PASSWORD=${keys.authenticatorAdminPassword}

# Proxy
PROXY_PORT=${DEFAULT_PROXY_PORT}

# Auth secrets (auto-generated, keep safe)
JWT_SECRET=${keys.jwtSecret}
ANON_KEY=${keys.anonKey}
SERVICE_ROLE_KEY=${keys.serviceRoleKey}

# Direct admin connection used by the CLI tooling ONLY (pgstack migration /
# generate — these run DDL, so they connect as the superuser). The network-
# exposed proxy does NOT use this; it connects as 'authenticator' (see
# docker-compose.yml).
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:${DEFAULT_DB_PORT}/${DEFAULT_DB_NAME}

# OAuth (uncomment and fill to enable)
# GOOGLE_CLIENT_ID=
# GOOGLE_CLIENT_SECRET=
# GITHUB_CLIENT_ID=
# GITHUB_CLIENT_SECRET=
`;
}

function generateEnvExample(): string {
  return `# pgStack Environment
# Copy to .env and fill in values. EVERY secret below MUST be replaced before
# the proxy is exposed to the network — the strict production validator
# (PGSTACK_ENV=production) will refuse to start with placeholder values.
#
# Generate each secret with:
#   for v in POSTGRES_PASSWORD JWT_SECRET ANON_KEY SERVICE_ROLE_KEY SECRETS_ENCRYPTION_KEY; do
#     printf '%s=%s\\n' "$v" "$(openssl rand -base64 32)" >> .env
#   done

POSTGRES_PASSWORD=<openssl rand -base64 32>
POSTGRES_DB=${DEFAULT_DB_NAME}
PG_PORT=${DEFAULT_DB_PORT}
PROXY_PORT=${DEFAULT_PROXY_PORT}

# Login passwords for the two powerless proxy roles (not the superuser), split
# so a data-plane compromise can't reach service_role. URL-safe (they land in
# the proxy DSNs): openssl rand -hex 24
AUTHENTICATOR_PASSWORD=<openssl rand -hex 24>
AUTHENTICATOR_ADMIN_PASSWORD=<openssl rand -hex 24>

JWT_SECRET=<openssl rand -base64 32>
ANON_KEY=<openssl rand -base64 32>
SERVICE_ROLE_KEY=<openssl rand -base64 32>

# Encrypts edge function env vars and webhook signing secrets at rest.
# Required if you create any encrypted webhook or store env vars on
# pgstack.edge_functions; otherwise the proxy will refuse those operations.
SECRETS_ENCRYPTION_KEY=<openssl rand -base64 32>

DATABASE_URL=postgres://postgres:\${POSTGRES_PASSWORD}@127.0.0.1:${DEFAULT_DB_PORT}/${DEFAULT_DB_NAME}

# Set to "production" to enable the fail-fast validator (refuses placeholders,
# dev flags like ENABLE_SQL_ENDPOINT, ALLOW_PERMISSIVE_CORS, etc.).
# PGSTACK_ENV=production

# GOOGLE_CLIENT_ID=
# GOOGLE_CLIENT_SECRET=
# GITHUB_CLIENT_ID=
# GITHUB_CLIENT_SECRET=
`;
}

function generateGitignore(): string {
  return `.env
node_modules/
types/database.ts
`;
}

function generateBootstrapMigration(): string {
  // Round-31 Tier 2.3: the SECURITY-CRITICAL backbone (roles, schemas,
  // auth tables, RLS, default-deny grants, function-execute revoke) is
  // read verbatim from cli/templates/bootstrap-core.sql — itself
  // generated from docker/init.sql by scripts/sync-cli-bootstrap.mjs.
  // SoT for that region is docker/init.sql; CI fails on drift between
  // the source region and the template. Anything CLI-specific (the
  // "how to add your own tables" guidance below) is appended here.
  const core = readBootstrapCore();
  return `-- pgStack bootstrap migration
${core}
-- For each NEW user table you add under public/, explicitly grant only
-- what the API needs and rely on RLS to scope rows. Example:
--
--   CREATE TABLE public.todos (...);
--   ALTER TABLE public.todos ENABLE ROW LEVEL SECURITY;
--   CREATE POLICY todos_owner ON public.todos
--     FOR ALL TO authenticated
--     USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
--   GRANT SELECT, INSERT, UPDATE, DELETE ON public.todos TO authenticated;
--   GRANT SELECT                         ON public.todos TO anon;  -- if public-readable
--
-- For RPC-exposed functions, GRANT EXECUTE explicitly (default-deny applies):
--
--   CREATE FUNCTION public.search_users(q text) RETURNS SETOF users ...;
--   GRANT EXECUTE ON FUNCTION public.search_users(text) TO authenticated;
`;
}


function generateSeed(): string {
  return `-- Seed data
-- Run with: npx pgstack db seed

-- Add your seed data here, for example:
-- INSERT INTO products (name, price) VALUES
--   ('Widget', 9.99),
--   ('Gadget', 19.99);
`;
}

function generateClaudeMd(projectName: string): string {
  return `# ${projectName}

A pgStack project: PostgreSQL with the \`pg_reactive\` extension, plus one
stateless proxy that serves REST, auth, realtime, storage and edge functions.

## Start here

- \`.claude/skills/pgstack-init/SKILL.md\` — commands, layout, development vs
  production posture.
- \`.claude/skills/pgstack-live-query/SKILL.md\` — how to add a live query, and
  what each "the delta never arrives" symptom means.

Read the live-query skill **before** touching realtime. Two things in it are
not guessable from the API and are expensive to get wrong: \`pgr.subscribe\`
must never be granted to an application role (it stores SQL that
\`SECURITY DEFINER\` triggers re-execute), and subscriptions must be restored
with \`SELECT pgr.restore_subscriptions();\` after any database restart that the
bundled entrypoint did not perform.

## Conventions

- Schema changes go in \`migrations/\`, applied with \`npx pgstack migration run\`.
- Generated types live in \`types/\` — regenerate with \`npx pgstack generate types\`.
- \`.env\` holds generated secrets. Never commit it, never paste its values.
- \`PGSTACK_ENV=production\` makes the proxy refuse placeholder secrets and
  demand SMTP. A boot failure there is the validator working.
`;
}

function generateStarterPage(projectName: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${projectName}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f9fafb; color: #111827; display: flex; align-items: center; justify-content: center; min-height: 100vh; }
    .card { background: #fff; border-radius: 12px; box-shadow: 0 1px 3px rgba(0,0,0,0.1); padding: 2rem; max-width: 420px; width: 100%; }
    h1 { font-size: 1.5rem; margin-bottom: 0.5rem; }
    p { color: #6b7280; margin-bottom: 1.5rem; }
    .links { display: flex; flex-direction: column; gap: 0.5rem; }
    .links a { color: #2563eb; text-decoration: none; font-size: 0.95rem; }
    .links a:hover { text-decoration: underline; }
    .status { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #d1d5db; margin-right: 6px; vertical-align: middle; }
    .status.ok { background: #10b981; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${projectName}</h1>
    <p>Your pgStack app is running. <span class="status" id="dot"></span><span id="health">checking...</span></p>
    <div class="links">
      <a href="/rest/v1/">REST API</a>
      <a href="/health">Health check</a>
      <a href="/studio/">Studio</a>
    </div>
  </div>
  <script>
    fetch('/health').then(r => r.json()).then(() => {
      document.getElementById('dot').classList.add('ok');
      document.getElementById('health').textContent = 'healthy';
    }).catch(() => {
      document.getElementById('health').textContent = 'unreachable';
    });
  </script>
</body>
</html>
`;
}
