import { render, screen } from "@testing-library/react";
import { ClerkSafeProvider, noOpClerk } from "@/hooks/use-clerk-safe.client";
import type { ClerkSafeInterface } from "@/types/features/clerk";
import { ClerkSignInForm } from "@/app/sign-in/[[...sign-in]]/sign-in-form.client";
import { AdminHeader } from "@/components/features/admin/admin-header.client";

vi.mock("next/navigation", () => ({
  usePathname: () => "/admin",
}));

/** Stands in for Clerk's script, which draws its own markup into the node it is given. */
function drawInto(node: HTMLElement, label: string): () => void {
  node.textContent = label;
  return () => {
    node.textContent = "";
  };
}

const loadedClerk: ClerkSafeInterface = {
  ...noOpClerk,
  isConfigured: true,
  isLoaded: true,
  mountSignIn: (node, props) => drawInto(node, `Sign in, then open ${props.fallbackRedirectUrl}`),
  mountUserButton: (node) => drawInto(node, "Account"),
};

describe("Clerk UI attachment", () => {
  it("holds the sign-in form's place until Clerk has loaded, then shows the form", () => {
    const { container, rerender } = render(
      <ClerkSafeProvider value={{ ...loadedClerk, isLoaded: false }}>
        <ClerkSignInForm />
      </ClerkSafeProvider>,
    );
    expect(container.querySelector(".animate-pulse")).toBeInTheDocument();
    expect(screen.queryByText(/Sign in/)).not.toBeInTheDocument();

    rerender(
      <ClerkSafeProvider value={loadedClerk}>
        <ClerkSignInForm />
      </ClerkSafeProvider>,
    );
    expect(screen.getByText("Sign in, then open /admin")).toBeInTheDocument();
    expect(container.querySelector(".animate-pulse")).not.toBeInTheDocument();
  });

  it("shows the account button in the admin header only when Clerk is configured", () => {
    const { rerender } = render(
      <ClerkSafeProvider value={noOpClerk}>
        <AdminHeader />
      </ClerkSafeProvider>,
    );
    expect(screen.queryByText("Account")).not.toBeInTheDocument();

    rerender(
      <ClerkSafeProvider value={loadedClerk}>
        <AdminHeader />
      </ClerkSafeProvider>,
    );
    expect(screen.getByText("Account")).toBeInTheDocument();
  });
});
