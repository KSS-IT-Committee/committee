// Liveness probe for 2026-server-ansible's deploy contract (port 3000,
// /api/health). Gains a database check once the app has a database.
export const dynamic = "force-dynamic";

export function GET() {
  return new Response("ok", { status: 200 });
}
