/**
 * Providers Component
 *
 * This component is responsible for providing the necessary providers to the application.
 * It wraps the application in ClerkProvider for authentication and ThemeProvider for theming.
 * The TerminalProvider is localized to the terminal subtree.
 */

"use client";

import { Suspense } from "react";
import { ClerkProvider, useClerk } from "@clerk/nextjs";
import { dark } from "@clerk/themes";
import { ThemeProvider, useTheme } from "@/components/ui/theme/theme-provider.client";
import { ClerkSafeProvider, noOpClerk } from "@/hooks/use-clerk-safe.client";

/**
 * Check if Clerk is configured (publishable key available)
 * This is a build-time constant since NEXT_PUBLIC_ vars are inlined
 */
const isClerkConfigured = Boolean(process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY);

/**
 * Inner providers that need access to theme context
 * Conditionally wraps with ClerkProvider only if configured
 */
function ThemedClerkProvider({ children }: { children: React.ReactNode }) {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === "dark";

  // Skip Clerk if not configured (missing publishable key)
  if (!isClerkConfigured) {
    return <ClerkSafeProvider value={noOpClerk}>{children}</ClerkSafeProvider>;
  }

  return (
    <Suspense fallback={<ClerkSafeProvider value={noOpClerk}>{children}</ClerkSafeProvider>}>
      <ClerkProvider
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

  return (
    <ClerkSafeProvider
      value={{
        signOut: (options) => clerk.signOut(options),
      }}
    >
      {children}
    </ClerkSafeProvider>
  );
}

/**
 * Root providers component wrapping theme and auth
 */
function Providers({ children }: { children: React.ReactNode }) {
  return (
    <ThemeProvider disableTransitionOnChange enableSystem attribute="class" defaultTheme="system">
      <ThemedClerkProvider>{children}</ThemedClerkProvider>
    </ThemeProvider>
  );
}

export { Providers };
