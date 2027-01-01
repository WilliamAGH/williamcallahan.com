/**
 * Mock for next/navigation
 */
import { vi } from "vitest";
import type * as NextNavigation from "next/navigation";

type AppRouterInstance = ReturnType<typeof NextNavigation.useRouter>;
type Unconfigured<F extends (...args: never[]) => unknown> = (
  ...args: Parameters<F>
) => ReturnType<F> | undefined;

const mockRouter = {
  push: vi.fn<AppRouterInstance["push"]>(),
  replace: vi.fn<AppRouterInstance["replace"]>(),
  prefetch: vi.fn<AppRouterInstance["prefetch"]>(),
  back: vi.fn<AppRouterInstance["back"]>(),
  forward: vi.fn<AppRouterInstance["forward"]>(),
  refresh: vi.fn<AppRouterInstance["refresh"]>(),
  bfcacheId: "mock-bfcache-id",
};

const mockSearchParams = {
  get: vi.fn<Unconfigured<URLSearchParams["get"]>>(),
  has: vi.fn<Unconfigured<URLSearchParams["has"]>>(),
  getAll: vi.fn<Unconfigured<URLSearchParams["getAll"]>>(),
  keys: vi.fn<Unconfigured<URLSearchParams["keys"]>>(),
  values: vi.fn<Unconfigured<URLSearchParams["values"]>>(),
  entries: vi.fn<Unconfigured<URLSearchParams["entries"]>>(),
  toString: vi.fn<Unconfigured<URLSearchParams["toString"]>>(),
};

export const useRouter = vi.fn<typeof NextNavigation.useRouter>(() => mockRouter);
export const useSearchParams = vi.fn<() => typeof mockSearchParams>(() => mockSearchParams);
export const usePathname = vi.fn<typeof NextNavigation.usePathname>(() => "/");
export const useParams = vi.fn<() => ReturnType<typeof NextNavigation.useParams>>(() => ({}));
export const redirect = vi.fn<Unconfigured<typeof NextNavigation.redirect>>();
export const permanentRedirect = vi.fn<Unconfigured<typeof NextNavigation.permanentRedirect>>();
export const notFound = vi.fn<Unconfigured<typeof NextNavigation.notFound>>();
