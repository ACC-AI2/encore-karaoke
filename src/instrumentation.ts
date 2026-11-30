/**
 * Runs once when a Next server starts (node runtime only): logs which admin sign-in file
 * it uses and whether admin / admin is active (src/lib/admin/startup.ts).
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { adminStartupLine } = await import("./lib/admin/startup");
  console.log(await adminStartupLine());
}
