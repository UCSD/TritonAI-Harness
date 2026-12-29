import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const relayRoot = NodePath.resolve(here, "..");
const outDir = NodePath.join(relayRoot, "dist-node");

NodeChildProcess.execFileSync("pnpm", ["exec", "vp", "pack"], {
  cwd: relayRoot,
  stdio: "inherit",
});

// Copy SQL migrations so nodeServer can apply them on startup.
const migrationsSrc = NodePath.join(relayRoot, "migrations", "postgres");
const migrationsDst = NodePath.join(outDir, "migrations", "postgres");
NodeFS.mkdirSync(NodePath.dirname(migrationsDst), { recursive: true });
NodeFS.cpSync(migrationsSrc, migrationsDst, { recursive: true });

// Copy @electric-sql/pglite runtime assets (WASM + data bundle) so DSMLP needs zero npm install.
const pglitePkgPath = NodePath.join(relayRoot, "node_modules", "@electric-sql", "pglite");
const pgliteRealPath = NodeFS.realpathSync(pglitePkgPath);
const pgliteDst = NodePath.join(outDir, "node_modules", "@electric-sql", "pglite");
NodeFS.mkdirSync(NodePath.dirname(pgliteDst), { recursive: true });
NodeFS.cpSync(pgliteRealPath, pgliteDst, { recursive: true });

NodeFS.writeFileSync(
  NodePath.join(outDir, "package.json"),
  JSON.stringify({ name: "t3code-relay-node", private: true, type: "module" }, null, 2) + "\n",
);

console.log(`Built portable DSMLP relay bundle at ${outDir}`);
