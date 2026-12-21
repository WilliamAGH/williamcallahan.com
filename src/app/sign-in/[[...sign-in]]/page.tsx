/**
 * Sign-In Page
 *
 * Clerk authentication sign-in page using catch-all routing for multi-step flows.
 * The [[...sign-in]] pattern allows Clerk to handle SSO callbacks, MFA, etc.
 *
 * @see https://clerk.com/docs/references/nextjs/custom-sign-in-page
 */

import type { Metadata } from "next";
import { Suspense } from "react";
import { SignIn } from "@clerk/nextjs";
import { redirect } from "next/navigation";

export const metadata: Metadata = {
  title: "Sign In",
  robots: { index: false, follow: false },
  alternates: { canonical: null },
};

/**
 * Check if Clerk is configured (publishable key available)
 */
const isClerkConfigured = Boolean(process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY);

export default function SignInPage() {
  // Redirect to home if Clerk isn't configured
  if (!isClerkConfigured) {
    redirect("/");
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-background">
      <Suspense
        fallback={
          <div
            className="h-[420px] w-full max-w-[400px] rounded-[12px] bg-gray-100 dark:bg-gray-900 animate-pulse"
            aria-hidden="true"
          />
        }
      >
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
      </Suspense>
    </main>
  );
}
