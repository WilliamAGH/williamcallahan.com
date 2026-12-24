/**
 * Clerk Sign-In Form
 *
 * Attaches Clerk's sign-in form once Clerk has loaded, and holds its place with a
 * skeleton until then.
 */

"use client";

import { useCallback } from "react";
import { useClerkSafe } from "@/hooks/use-clerk-safe.client";

export function SignInSkeleton() {
  return (
    <div
      className="h-[420px] w-full max-w-[400px] rounded-[12px] bg-gray-100 dark:bg-gray-900 animate-pulse"
      aria-hidden="true"
    />
  );
}

export function ClerkSignInForm() {
  const { isConfigured, isLoaded, mountSignIn } = useClerkSafe();

  const attachSignIn = useCallback(
    (node: HTMLDivElement) =>
      mountSignIn(node, {
        appearance: {
          elements: {
            rootBox: "mx-auto",
            card: "shadow-lg",
          },
        },
        fallbackRedirectUrl: "/admin",
        routing: "path",
        path: "/sign-in",
      }),
    [mountSignIn],
  );

  return isConfigured && isLoaded ? <div ref={attachSignIn} /> : <SignInSkeleton />;
}
