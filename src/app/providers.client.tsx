/**
 * Providers Component
 *
 * Wraps the application in ThemeProvider and conditionally ClerkProvider when
 * Clerk environment variables are configured.
 */

"use client";

import { Suspense } from "react";
import { ClerkProvider, useAuth, useClerk } from "@clerk/nextjs";
import { dark } from "@clerk/themes";
import { ThemeProvider, useTheme } from "@/components/ui/theme/theme-provider.client";
import { ClerkSafeProvider, noOpClerk } from "@/hooks/use-clerk-safe.client";

const isClerkConfigured = Boolean(process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY);

function ThemedClerkProvider({ children }: { children: React.ReactNode }) {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === "dark";

  if (!isClerkConfigured) {
    return <ClerkSafeProvider value={noOpClerk}>{children}</ClerkSafeProvider>;
  }

  return (
    <Suspense fallback={<ClerkSafeProvider value={noOpClerk}>{children}</ClerkSafeProvider>}>
      <ClerkProvider
        afterSignOutUrl="/"
        appearance={{
          theme: isDark ? dark : undefined,
          variables: {
            colorPrimary: isDark ? "#60a5fa" : "#2563eb",
            colorBackground: isDark ? "#1a1b26" : "#ffffff",
            colorForeground: isDark ? "#e5e7eb" : "#1f2937",
          },
        }}
      >
        <ConfiguredClerkSafeProvider>{children}</ConfiguredClerkSafeProvider>
      </ClerkProvider>
    </Suspense>
  );
}

function ConfiguredClerkSafeProvider({ children }: { children: React.ReactNode }) {
  const clerk = useClerk();
  const { isLoaded, isSignedIn, userId } = useAuth();

  return (
    <ClerkSafeProvider
      value={{
        isSignedIn: Boolean(isSignedIn),
        isLoaded,
        userId: userId ?? null,
        isConfigured: true,
        signOut: (options) => clerk.signOut(options),
      }}
    >
      {children}
    </ClerkSafeProvider>
  );
}

function Providers({ children }: { children: React.ReactNode }) {
  return (
    <ThemeProvider disableTransitionOnChange enableSystem attribute="class" defaultTheme="system">
      <ThemedClerkProvider>{children}</ThemedClerkProvider>
    </ThemeProvider>
  );
}

export { Providers };
