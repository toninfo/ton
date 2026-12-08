/** Loads `ton mirror` only when the command runs (see main.ts). */
export const loadMirrorCommand = () => import("./cli.ts");
