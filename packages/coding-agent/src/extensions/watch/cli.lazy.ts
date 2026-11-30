/** Loads `ton watch` only when the command runs (see main.ts). */
export const loadWatchCommand = () => import("./cli.ts");
