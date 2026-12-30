#!/usr/bin/env node
import { setupCli } from "./cli/setup.ts";
import { sanitizeGuardProcessEnv } from "./core/guard-env.ts";
import { main } from "./main.ts";

const argv = process.argv.slice(2);
// Guard env belongs to the external agent's shell only. `guard-shell` itself keeps it so the
// wrapped shell and PATH shims keep working; every other ton invocation (daemons, collector,
// schedule jobs, deploys) starts from a clean environment instead of inheriting stale shims.
if (argv[0] !== "guard-shell") sanitizeGuardProcessEnv(process.env);
setupCli();
main(argv);
