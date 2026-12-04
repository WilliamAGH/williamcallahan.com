import { render } from "@testing-library/react";
import { Analytics } from "@/components/analytics/analytics.client";

vi.mock("next/script", () => ({
  default: ({
    async: _async,
    strategy: _strategy,
    ...props
  }: React.ComponentProps<"script"> & { strategy: string }) => <script {...props} />,
}));

describe("Analytics", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://site.example.com");
    vi.stubEnv("NEXT_PUBLIC_PLAUSIBLE_URL", "https://analytics.example.com/");
  });

  afterEach(() => vi.unstubAllEnvs());

  it("uses the configured Plausible origin for both script and events", () => {
    const { container } = render(<Analytics />);
    const script = container.querySelector("script#plausible");

    expect(script).toHaveAttribute("src", "https://analytics.example.com/js/script.js");
    expect(script).toHaveAttribute("data-api", "https://analytics.example.com/api/event");
    expect(script).toHaveAttribute("data-domain", "site.example.com");
    expect(container.querySelector("script#umami")).toBeNull();
  });

  it.each([
    ["NEXT_PUBLIC_PLAUSIBLE_URL", ""],
    ["NEXT_PUBLIC_PLAUSIBLE_URL", "http://analytics.example.com"],
    ["NEXT_PUBLIC_SITE_URL", ""],
  ])("omits Plausible when %s is %j without disabling other providers", (key, configuredUrl) => {
    vi.stubEnv(key, configuredUrl);
    const { container } = render(<Analytics />);

    expect(container.querySelector("script#plausible")).toBeNull();
    expect(container.querySelector("script#simple-analytics")).not.toBeNull();
    expect(container.querySelector("script#clicky")).not.toBeNull();
  });

  it("omits all analytics in development", () => {
    vi.stubEnv("NODE_ENV", "development");
    const { container } = render(<Analytics />);
    expect(container.querySelector("script")).toBeNull();
  });
});
