/** Loads `ton collector` only when the command runs (see main.ts). */
export const loadCollectorCommand = () => import("./cli.ts");
