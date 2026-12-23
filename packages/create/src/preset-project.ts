import * as fs from "fs";
import * as path from "path";
import crypto from "node:crypto";
import { execSync } from "child_process";
import type { StackPreset } from "./matrix.js";
import { generatePresetDockerCompose } from "./generators/docker-compose.js";
import {
  databaseName,
  generatePresetInitSql,
  postgresAppRole,
  postgresStratumRole,
  POSTGRES_APP_PASSWORD,
  POSTGRES_STRATUM_PASSWORD,
} from "./generators/init-sql.js";
import { constructsStratum, generateDbSetup } from "./generators/db-setup.js";
import { generateGitignore } from "./generators/gitignore.js";
import { generateMiddleware } from "./generators/middleware.js";
import { generatePresetPackageJson } from "./generators/package-json.js";
import { generatePresetReadme } from "./generators/readme.js";
import { generateTsconfig, rootSources } from "./generators/tsconfig.js";

function writeFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(filePath, content, "utf8");
  console.log(`  created  ${path.relative(process.cwd(), filePath)}`);
}

/** Local development password for the generated MongoDB app user. */
const MONGODB_APP_PASSWORD = "dev_app_password";

/**
 * MySQL 8 logs a user in with caching_sha2_password. Without TLS, mysql2 3.26
 * and later refuse to fetch the server's public key for it unless the URL asks
 * for that. The option is only in the local URLs of .env.example, so the
 * generated code keeps the safe default for every other server.
 */
const MYSQL_LOCAL_OPTIONS = "?allowPublicKeyRetrieval=true";

export function generatePresetEnv(projectName: string, preset: StackPreset): string {
  const dbName = databaseName(projectName, preset.database);
  const jwtSecret = crypto.randomBytes(32).toString("base64url");

  let dbUrl: string;
  let adminUrlLine = "";
  switch (preset.database) {
    case "postgres":
      // The app connects as the non-superuser role created in init.sql, so
      // row-level security applies to it. The superuser URL is for bootstrap
      // and migrations only.
      dbUrl = `postgres://${postgresAppRole(dbName)}:${POSTGRES_APP_PASSWORD}@localhost:5432/${dbName}`;
      adminUrlLine = `\n# Superuser: bootstrap and migrations only. It bypasses row-level security.\nDATABASE_SUPERUSER_URL=postgres://${dbName}:dev_password@localhost:5432/${dbName}\n` +
        `\n# Stratum's own login: the library's adminPool, which runs the Stratum migrations (see init.sql).\n` +
        `STRATUM_ADMIN_DATABASE_URL=postgres://${postgresStratumRole(dbName)}:${POSTGRES_STRATUM_PASSWORD}@localhost:5432/${dbName}\n`;
      break;
    case "mongodb":
      // The app connects as its own user, which npm run db:init creates. The
      // root user of docker-compose.yml is for db:init and provisioning only.
      dbUrl = `mongodb://${dbName}_app:${MONGODB_APP_PASSWORD}@localhost:27017/${dbName}?authSource=${dbName}`;
      adminUrlLine = `\n# Admin user (the root user of docker-compose.yml): npm run db:init and npm run tenant:provision only.\nMONGODB_ADMIN_URI=mongodb://${dbName}:dev_password@localhost:27017/${dbName}?authSource=admin\n`;
      break;
    case "mysql":
      dbUrl = `mysql://${dbName}:dev_password@localhost:3306/${dbName}${MYSQL_LOCAL_OPTIONS}`;
      adminUrlLine =
        preset.strategy === "shared"
          ? `\n# Admin user: creating and changing tables only. The app user cannot.\nDATABASE_SUPERUSER_URL=mysql://root:dev_root_password@localhost:3306/${dbName}${MYSQL_LOCAL_OPTIONS}\n`
          : `\n# Admin user: tenant provisioning only (npm run tenant:provision).\nDATABASE_SUPERUSER_URL=mysql://root:dev_root_password@localhost:3306/${dbName}${MYSQL_LOCAL_OPTIONS}\n`;
      break;
  }

  const urlKey = preset.database === "mongodb" ? "MONGODB_URI" : "DATABASE_URL";
  const urlNote =
    preset.database === "mysql"
      ? `# allowPublicKeyRetrieval=true is for the local server of docker-compose.yml only.
# Over a network, remove it and connect with TLS: without TLS, anyone on the
# network path could recover the password.
`
      : "";

  // The library refuses to load in production without both values.
  const keyLines = constructsStratum(preset)
    ? `
# Key material of @stratum-hq/lib, which production requires. Use other values
# for each environment. Do not lose the encryption key: the encrypted data
# needs it.
STRATUM_ENCRYPTION_KEY=${crypto.randomBytes(32).toString("hex")}
STRATUM_HKDF_SALT=${crypto.randomBytes(32).toString("hex")}
`
    : "";

  return `# Environment variables for ${projectName}
# Copy to .env and fill in values

# Database
${urlNote}${urlKey}=${dbUrl}
${adminUrlLine}
# Authentication
JWT_SECRET=${jwtSecret}
${keyLines}
# Stratum Control Plane
STRATUM_URL=http://localhost:3001
STRATUM_API_KEY=sk_test_your_key_here

NODE_ENV=development
`;
}

export function createPresetProject(
  projectName: string,
  preset: StackPreset,
  targetDir: string,
  skipInstall: boolean,
): void {
  const presetLabel = `${preset.database}/${preset.strategy}/${preset.orm}/${preset.framework}`;
  console.log(`\nCreating ${projectName} with preset ${presetLabel}...\n`);

  // package.json
  writeFile(
    path.join(targetDir, "package.json"),
    generatePresetPackageJson(projectName, preset),
  );

  // docker-compose.yml
  writeFile(
    path.join(targetDir, "docker-compose.yml"),
    generatePresetDockerCompose(projectName, preset),
  );

  // init.sql (if applicable)
  const initSql = generatePresetInitSql(projectName, preset);
  if (initSql !== null) {
    writeFile(path.join(targetDir, "init.sql"), initSql);
  }

  // .env.example
  writeFile(
    path.join(targetDir, ".env.example"),
    generatePresetEnv(projectName, preset),
  );

  // .gitignore: keeps the .env file that the README asks for out of git.
  writeFile(path.join(targetDir, ".gitignore"), generateGitignore(preset.orm === "prisma"));

  // Database setup files (ORM config, tenant helpers)
  const dbFiles = generateDbSetup(preset);
  for (const file of dbFiles) {
    writeFile(path.join(targetDir, file.filename), file.content);
  }

  // Framework middleware / server entry point
  const middlewareFiles = generateMiddleware(projectName, preset);
  for (const file of middlewareFiles) {
    writeFile(path.join(targetDir, file.filename), file.content);
  }

  // README
  writeFile(
    path.join(targetDir, "README.md"),
    generatePresetReadme(projectName, preset),
  );

  // tsconfig.json
  writeFile(
    path.join(targetDir, "tsconfig.json"),
    generateTsconfig(preset.framework, rootSources(preset)),
  );

  // npm install
  if (!skipInstall) {
    console.log("\nInstalling dependencies...\n");
    try {
      execSync("npm install", { cwd: targetDir, stdio: "inherit" });
    } catch {
      console.warn("\nWarning: npm install failed. Run it manually in the project directory.");
    }
  }
}
