import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ClerkSafeProvider, noOpClerk } from "@/hooks/use-clerk-safe.client";

const signInSpy = vi.fn<(props: Record<string, unknown>) => React.ReactElement>(() => (
  <div data-testid="clerk-sign-in" />
));
const userButtonSpy = vi.fn<(props: Record<string, unknown>) => React.ReactElement>(() => (
  <div data-testid="clerk-user-button" />
));

vi.mock("@clerk/nextjs", () => ({
  SignIn: (props: Record<string, unknown>) => signInSpy(props),
  UserButton: (props: Record<string, unknown>) => userButtonSpy(props),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/admin",
}));

import { ClerkSignInForm } from "@/app/sign-in/[[...sign-in]]/sign-in-form.client";
import { AdminHeader } from "@/components/features/admin/admin-header.client";

const configuredClerk = {
  ...noOpClerk,
  isConfigured: true,
};

describe("Clerk UI component provider gating", () => {
  beforeEach(() => {
    signInSpy.mockClear();
    userButtonSpy.mockClear();
  });

  it("omits <SignIn /> while ClerkSafeProvider is unconfigured (Suspense fallback)", () => {
    const html = renderToStaticMarkup(
      <ClerkSafeProvider value={noOpClerk}>
        <ClerkSignInForm />
      </ClerkSafeProvider>,
    );

    expect(signInSpy).not.toHaveBeenCalled();
    expect(html).toContain("animate-pulse");
  });

  it("renders <SignIn /> once ClerkSafeProvider is configured", () => {
    const html = renderToStaticMarkup(
      <ClerkSafeProvider value={configuredClerk}>
        <ClerkSignInForm />
      </ClerkSafeProvider>,
    );

    expect(signInSpy).toHaveBeenCalledTimes(1);
    expect(html).toContain('data-testid="clerk-sign-in"');
  });

  it("omits <UserButton /> while ClerkSafeProvider is unconfigured", () => {
    const html = renderToStaticMarkup(
      <ClerkSafeProvider value={noOpClerk}>
        <AdminHeader />
      </ClerkSafeProvider>,
    );

    expect(userButtonSpy).not.toHaveBeenCalled();
    expect(html).not.toContain('data-testid="clerk-user-button"');
  });

  it("renders <UserButton /> once ClerkSafeProvider is configured", () => {
    const html = renderToStaticMarkup(
      <ClerkSafeProvider value={configuredClerk}>
        <AdminHeader />
      </ClerkSafeProvider>,
    );

    expect(userButtonSpy).toHaveBeenCalledTimes(1);
    expect(html).toContain('data-testid="clerk-user-button"');
  });
});
