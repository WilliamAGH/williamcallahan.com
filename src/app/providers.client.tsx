/**
 * Providers Component
 *
 * Wraps the application in ThemeProvider and, when Clerk environment variables are
 * configured, runs ClerkProvider beside the page.
 */

"use client";

import { Suspense, useEffect, useState } from "react";
import { ClerkProvider, useAuth, useClerk } from "@clerk/nextjs";
import { dark } from "@clerk/themes";
import { ThemeProvider, useTheme } from "@/components/ui/theme/theme-provider.client";
import { ClerkSafeProvider, noOpClerk } from "@/hooks/use-clerk-safe.client";
import type { ClerkSafeInterface } from "@/types/features/clerk";

const isClerkConfigured = Boolean(process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY);
const { cssLayerName, ...darkAppearance } = dark;
const darkTheme = { ...darkAppearance, ...(cssLayerName === undefined ? {} : { cssLayerName }) };

/**
 * Clerk's provider reads the pathname, which suspends while a dynamic route prerenders. Wrapping
 * the page in it would make React render every such page twice (fallback, then content), so it
 * runs beside the page and publishes its session through ClerkSafeProvider.
 */
function ClerkSession({ publish }: { publish: (session: ClerkSafeInterface) => void }) {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === "dark";

  return (
    <ClerkProvider
      afterSignOutUrl="/"
      appearance={{
        ...(isDark && { theme: darkTheme }),
        variables: {
          colorPrimary: isDark ? "#60a5fa" : "#2563eb",
          colorBackground: isDark ? "#1a1b26" : "#ffffff",
          colorForeground: isDark ? "#e5e7eb" : "#1f2937",
        },
      }}
    >
      <ClerkSessionPublisher publish={publish} />
    </ClerkProvider>
  );
}

function ClerkSessionPublisher({ publish }: { publish: (session: ClerkSafeInterface) => void }) {
  const clerk = useClerk();
  const { isLoaded, isSignedIn, userId } = useAuth();

  useEffect(() => {
    publish({
      isSignedIn: Boolean(isSignedIn),
      isLoaded,
      userId: userId ?? null,
      isConfigured: true,
      signOut: (options) => clerk.signOut(options),
      mountSignIn: (node, props) => {
        clerk.mountSignIn(node, props);
        return () => clerk.unmountSignIn(node);
      },
      mountUserButton: (node, props) => {
        clerk.mountUserButton(node, props);
        return () => clerk.unmountUserButton(node);
      },
    });
  }, [clerk, isLoaded, isSignedIn, publish, userId]);

  return null;
}

function Providers({ children }: { children: React.ReactNode }) {
  const [clerkSession, setClerkSession] = useState<ClerkSafeInterface>(noOpClerk);

  return (
    <ThemeProvider disableTransitionOnChange enableSystem attribute="class" defaultTheme="system">
      <ClerkSafeProvider value={clerkSession}>{children}</ClerkSafeProvider>
      {isClerkConfigured && (
        <Suspense fallback={null}>
          <ClerkSession publish={setClerkSession} />
        </Suspense>
      )}
    </ThemeProvider>
  );
}

export { Providers };
