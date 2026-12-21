/**
 * Admin Layout
 *
 * Wraps protected /admin routes with non-indexed metadata and shared navigation.
 */

import type { Metadata } from "next";
import { Suspense } from "react";
import { AdminHeader } from "@/components/features/admin/admin-header.client";

export const metadata: Metadata = {
  title: {
    default: "Admin",
    template: "%s | Admin",
  },
  robots: {
    index: false,
    follow: false,
  },
  alternates: {
    canonical: null,
  },
};

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto w-full sm:max-w-[95%] xl:max-w-[1400px] xl:px-[16px] 2xl:max-w-[1800px]">
      <Suspense
        fallback={<div className="min-h-[48px] border-b border-gray-200 dark:border-gray-800" />}
      >
        <AdminHeader />
      </Suspense>
      <div className="py-[20px]">{children}</div>
    </div>
  );
}
