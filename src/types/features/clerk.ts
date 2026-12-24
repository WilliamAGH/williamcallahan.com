/**
 * Clerk Integration Types
 * @module types/features/clerk
 * @description Type definitions for safe Clerk integration that works
 * when Clerk is not configured.
 */

import type { SignIn, UserButton } from "@clerk/nextjs";
import type { ComponentProps } from "react";

/**
 * SignOut options - subset of Clerk's SignOutOptions
 */
export interface SignOutOptions {
  /** Redirect URL to navigate to after sign out */
  redirectUrl?: string;
  /** Specific session ID to sign out (for multi-session apps) */
  sessionId?: string;
}

/**
 * Minimal Clerk interface for safe hook usage.
 * Contains only the state and action surface actually used by this codebase.
 */
export interface ClerkSafeInterface {
  isSignedIn: boolean;
  isLoaded: boolean;
  userId: string | null;
  isConfigured: boolean;
  signOut: (options?: SignOutOptions) => Promise<void>;
  /** Attach Clerk's sign-in form to a node; returns the detach function. */
  mountSignIn: (node: HTMLDivElement, props: ComponentProps<typeof SignIn>) => () => void;
  /** Attach Clerk's account button to a node; returns the detach function. */
  mountUserButton: (node: HTMLDivElement, props: ComponentProps<typeof UserButton>) => () => void;
}

/**
 * Auth state passed into client terminal commands for protected-route redirects.
 */
export interface TerminalAuthState {
  isSignedIn: boolean;
  isConfigured: boolean;
}
