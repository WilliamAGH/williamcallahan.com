/**
 * Admin File Upload Page
 *
 * Wraps the client upload workspace in Suspense for Next.js 16 cacheComponents.
 */

import type { Metadata } from "next";
import { Suspense } from "react";
import { AdminUploadWorkspace } from "@/components/features/admin/admin-upload-workspace.client";

export const metadata: Metadata = {
  title: "Upload",
  robots: { index: false, follow: false },
};

export default function AdminUploadPage() {
  return (
    <Suspense
      fallback={
        <div
          className="h-[320px] rounded-[12px] bg-gray-100 dark:bg-gray-900 animate-pulse"
          aria-hidden="true"
        />
      }
    >
      <AdminUploadWorkspace />
    </Suspense>
  );
}
