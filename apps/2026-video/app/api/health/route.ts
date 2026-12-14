import { sql } from "drizzle-orm";

import { appdataDb } from "@/lib/appdata-db";
import { videoDb } from "@/lib/video-db";

// Liveness probe for 2026-server-ansible's deploy contract (port 3000,
// /api/health): healthy only when both databases answer.
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await Promise.all([
      appdataDb.execute(sql`select 1`),
      videoDb.execute(sql`select 1`),
    ]);
    return new Response("ok", { status: 200 });
  } catch {
    return new Response("db unreachable", { status: 503 });
  }
}
