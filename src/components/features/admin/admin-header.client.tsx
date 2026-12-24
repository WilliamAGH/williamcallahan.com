/**
 * Admin Navigation Header
 *
 * Compact single-row navigation bar for /admin routes with safe conditional
 * Clerk account button when Clerk is configured.
 */

"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback } from "react";
import { useClerkSafe } from "@/hooks/use-clerk-safe.client";
import { cn } from "@/lib/utils";

const ADMIN_NAV_LINKS = [
  { href: "/admin", label: "Overview" },
  { href: "/admin/upload", label: "Upload" },
] as const;

export function AdminHeader() {
  const pathname = usePathname();
  const { isConfigured, mountUserButton } = useClerkSafe();
  const attachUserButton = useCallback(
    (node: HTMLDivElement) =>
      mountUserButton(node, {
        appearance: {
          elements: {
            avatarBox: "h-[32px] w-[32px]",
          },
        },
      }),
    [mountUserButton],
  );

  return (
    <div className="flex min-h-[48px] flex-wrap items-center justify-between gap-x-[16px] gap-y-[4px] border-b border-gray-200 dark:border-gray-800">
      <div className="flex flex-wrap items-center gap-x-[16px] gap-y-[4px]">
        <span className="text-sm font-semibold leading-[1.35] text-gray-950 dark:text-gray-50">
          Admin
        </span>
        <nav
          aria-label="Admin navigation"
          className="flex flex-wrap items-center gap-x-[16px] gap-y-[4px]"
        >
          {ADMIN_NAV_LINKS.map((item) => {
            const isActive =
              item.href === "/admin" ? pathname === "/admin" : pathname.startsWith(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={isActive ? "page" : undefined}
                className={cn(
                  "relative inline-flex min-h-[44px] items-center text-sm font-medium leading-[1.35] transition-colors",
                  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:focus-visible:outline-blue-400 rounded-[6px]",
                  "after:pointer-events-none after:absolute after:inset-x-0 after:bottom-[6px] after:h-[2px]",
                  isActive
                    ? "text-gray-950 dark:text-gray-50 after:bg-blue-600 dark:after:bg-blue-400"
                    : "text-gray-600 hover:text-gray-950 dark:text-gray-400 dark:hover:text-gray-100 after:bg-transparent",
                )}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>
      </div>

      {isConfigured && <div ref={attachUserButton} className="flex items-center" />}
    </div>
  );
}
