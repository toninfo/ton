/** Loads `ton memory` / `ton task` only when the command runs (see main.ts). */
export const loadMemoryCommand = () => import("./cli.ts");
