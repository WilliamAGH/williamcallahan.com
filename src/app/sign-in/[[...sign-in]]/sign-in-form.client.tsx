/**
 * Clerk Sign-In Gate
 *
 * Keeps Clerk's <SignIn /> inside an active <ClerkProvider /> boundary so it
 * never calls useSession() while the outer Suspense fallback is rendering.
 */

"use client";

import { SignIn } from "@clerk/nextjs";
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
  const { isConfigured } = useClerkSafe();

  if (!isConfigured) {
    return <SignInSkeleton />;
  }

  return (
    <SignIn
      appearance={{
        elements: {
          rootBox: "mx-auto",
          card: "shadow-lg",
        },
      }}
      fallbackRedirectUrl="/admin"
      routing="path"
      path="/sign-in"
    />
  );
}
