/**
 * Safe Clerk Hook
 *
 * Provides a safe Clerk context that always exists, even when Clerk is disabled.
 * ClerkProvider runs beside the page (app/providers.client.tsx), so Clerk's own React
 * components and hooks have no provider here: use this context instead.
 */

"use client";

import { createContext, createElement, useContext, type ReactNode } from "react";
import type { ClerkSafeInterface, SignOutOptions } from "@/types/features/clerk";

/**
 * No-op Clerk implementation for when Clerk is not configured.
 * Stable reference - never recreated.
 */
export const noOpClerk: ClerkSafeInterface = {
  isSignedIn: false,
  isLoaded: true,
  userId: null,
  isConfigured: false,
  signOut: (_options?: SignOutOptions) => {
    console.warn("[Clerk] signOut called but Clerk is not configured");
    return Promise.resolve();
  },
  mountSignIn: () => () => {},
  mountUserButton: () => () => {},
};

const ClerkSafeContext = createContext<ClerkSafeInterface>(noOpClerk);

export function ClerkSafeProvider({
  children,
  value,
}: {
  children: ReactNode;
  value: ClerkSafeInterface;
}) {
  return createElement(ClerkSafeContext.Provider, { value }, children);
}

/**
 * Safe version of Clerk access for components that need session status or sign-out.
 */
export function useClerkSafe(): ClerkSafeInterface {
  return useContext(ClerkSafeContext);
}
