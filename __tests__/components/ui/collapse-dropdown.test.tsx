import { render } from "@testing-library/react";

import { CollapseDropdown } from "@/components/ui/collapse-dropdown.client";
import { CollapseDropdownProvider } from "@/lib/context/collapse-dropdown-context.client";

describe("CollapseDropdown id handling", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("derives the details id from a string summary without a development warning", () => {
    vi.stubEnv("NODE_ENV", "development");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const { container } = render(
      <CollapseDropdownProvider>
        <CollapseDropdown summary="1.2: Core Maven Lifecycle & Commands">body</CollapseDropdown>
      </CollapseDropdownProvider>,
    );

    expect(container.querySelector("details")?.id).toBe("core-maven-lifecycle--commands");
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns in development when neither an id nor a string summary is available", () => {
    vi.stubEnv("NODE_ENV", "development");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    render(
      <CollapseDropdownProvider>
        <CollapseDropdown summary={<span>Rich summary</span>}>body</CollapseDropdown>
      </CollapseDropdownProvider>,
    );

    expect(warn).toHaveBeenCalledWith(
      "CollapseDropdown: id prop is required when summary is not a string",
    );
  });
});
