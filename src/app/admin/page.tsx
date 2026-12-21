/**
 * Admin Dashboard Page
 */

import type { Metadata } from "next";
import { AdminOverviewClient } from "@/components/features/admin/admin-overview.client";

export const metadata: Metadata = {
  title: "Overview",
  robots: { index: false, follow: false },
};

export default function AdminPage() {
  return <AdminOverviewClient />;
}
