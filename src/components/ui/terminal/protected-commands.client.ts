/**
 * Protected Terminal Commands (Admin & Upload)
 *
 * Handles auth-aware navigation for `/admin` and `/admin/upload` destinations.
 */

"use client";

import type { TerminalAuthState } from "@/types/features/clerk";
import type { CommandResult } from "@/types/terminal";

const UPLOAD_DESTINATION_ALIASES: { readonly [alias: string]: string } = {
  books: "books/epubs/",
  book: "books/epubs/",
  epub: "books/epubs/",
  epubs: "books/epubs/",
  covers: "books/covers/",
  cover: "books/covers/",
  images: "images/",
  image: "images/",
  documents: "documents/",
  document: "documents/",
  docs: "documents/",
  doc: "documents/",
};

function buildProtectedNavigationResult(
  targetPath: string,
  signedInMessage: string,
  authState?: TerminalAuthState,
): CommandResult {
  if (authState?.isConfigured && !authState.isSignedIn) {
    return {
      results: [
        {
          type: "text",
          id: crypto.randomUUID(),
          input: "",
          output: "Sign in required. Redirecting to sign in...",
          timestamp: Date.now(),
        },
      ],
      navigation: `/sign-in?redirect_url=${encodeURIComponent(targetPath)}`,
    };
  }

  return {
    results: [
      {
        type: "text",
        id: crypto.randomUUID(),
        input: "",
        output: signedInMessage,
        timestamp: Date.now(),
      },
    ],
    navigation: targetPath,
  };
}

export function resolveProtectedCommand(
  command: string,
  args: readonly string[],
  authState?: TerminalAuthState,
): CommandResult | null {
  if (command === "admin") {
    return buildProtectedNavigationResult("/admin", "Opening admin workspace...", authState);
  }

  if (command === "upload") {
    const rawTarget = args[0]?.trim().toLowerCase() ?? "";
    const mappedDestination = rawTarget ? UPLOAD_DESTINATION_ALIASES[rawTarget] : undefined;
    const targetPath = mappedDestination
      ? `/admin/upload?dest=${encodeURIComponent(mappedDestination)}`
      : "/admin/upload";
    const destinationLabel = mappedDestination ? ` (${mappedDestination})` : "";
    return buildProtectedNavigationResult(
      targetPath,
      `Opening upload${destinationLabel}...`,
      authState,
    );
  }

  return null;
}
