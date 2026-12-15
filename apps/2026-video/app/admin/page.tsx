import { redirect } from "next/navigation";

import { uploaderOrNotFound } from "@/lib/access";

export default async function AdminIndex() {
  await uploaderOrNotFound();
  redirect("/admin/videos");
}
