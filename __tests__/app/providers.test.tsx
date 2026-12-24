/**
 * Root Providers Tests
 * @description Clerk's provider suspends while a dynamic route prerenders. The page must still
 * reach the browser once: a Suspense fallback that repeats the page sends all of it twice.
 * @vitest-environment node
 */

import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { use, type ReactNode } from "react";
import { renderToPipeableStream } from "react-dom/server";

const clerkPathname = Promise.withResolvers<void>();

vi.mock("@clerk/nextjs", () => ({
  ClerkProvider: ({ children }: { children: ReactNode }) => {
    use(clerkPathname.promise);
    return children;
  },
  useAuth: () => ({ isLoaded: false }),
  useClerk: () => ({}),
}));

it("sends the page once while Clerk is still waiting", async () => {
  vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "pk_test_configured");
  const { Providers } = await import("@/app/providers.client");

  const received = new PassThrough();
  // Once the first bytes are out, anything Clerk held back arrives as a second copy.
  received.once("data", () => clerkPathname.resolve());
  const { pipe } = renderToPipeableStream(
    <html lang="en">
      <body>
        <Providers>
          <h1>Only heading</h1>
        </Providers>
      </body>
    </html>,
    { onShellReady: () => pipe(received) },
  );
  const html = await text(received);

  expect(html.match(/Only heading/g)).toHaveLength(1);
});
