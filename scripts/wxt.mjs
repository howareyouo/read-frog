/**
 * Cross-platform entry for the wxt CLI.
 *
 * npm scripts cannot carry inline env vars through cmd.exe on Windows:
 * `VAR=true wxt build` fails with `'VAR' is not recognized` — and exits 0, so
 * the command silently never ran (a stale `.output` then got loaded in Chrome
 * while everyone believed the build had succeeded). This wrapper parses
 * leading `VAR=true` tokens, spawns the real wxt CLI with the rest of the
 * args, and forwards its exit code so a broken build still fails `npm run`.
 *
 * Usage: node scripts/wxt.mjs VAR=true [VAR2=true ...] <wxt args...>
 */
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const args = process.argv.slice(2)
const envAssignments = []
const wxtArgs = []

// Leading `VAR=true` tokens are env assignments; everything from the first
// non-matching token on belongs to wxt.
for (const arg of args) {
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg) && wxtArgs.length === 0) {
    envAssignments.push(arg)
  } else {
    wxtArgs.push(arg)
  }
}

for (const assignment of envAssignments) {
  const index = assignment.indexOf("=")
  process.env[assignment.slice(0, index)] = assignment.slice(index + 1)
}

// Anchored to this file, not CWD, which npm may run scripts from anywhere.
// (The bin is spawned from its file path: `./bin/wxt.mjs` is not in wxt's
// exports map, and Node 26 no longer accepts file:// URLs as CLI entries.)
const wxtBin = fileURLToPath(new URL("../node_modules/wxt/bin/wxt.mjs", import.meta.url))

const result = spawnSync(process.execPath, [wxtBin, ...wxtArgs], { stdio: "inherit" })

process.exit(result.status ?? 1)
