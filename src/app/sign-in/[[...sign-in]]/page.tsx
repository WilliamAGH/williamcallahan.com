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
import { redirect } from "next/navigation";
import { ClerkSignInForm, SignInSkeleton } from "./sign-in-form.client";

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
      <Suspense fallback={<SignInSkeleton />}>
        <ClerkSignInForm />
      </Suspense>
    </main>
  );
}
