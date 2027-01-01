import { act, render, renderHook, screen } from "@testing-library/react";
import useSWRInfinite, { type SWRInfiniteResponse } from "swr/infinite";
import { projects } from "@/data/projects";
import { ProjectTagsClient } from "@/components/features/projects/project-tags.client";
import { EducationClient } from "@/components/features/education/education.client";
import { usePagination } from "@/hooks/use-pagination";
import { GlobalWindowRegistryProvider } from "@/lib/context/global-window-registry-context.client";
import { calculateBookmarksChecksum } from "@/lib/bookmarks/utils";
import { generateUniqueSlug } from "@/lib/utils/domain-utils";
import { getCanonicalCategoryKey } from "@/lib/utils/tag-utils";
import type { PaginatedResponse } from "@/types/lib";
import type { EducationClientProps } from "@/types/schemas/education";

vi.mock("swr/infinite");

type BookmarkPagesResponse = SWRInfiniteResponse<PaginatedResponse<{ id: string }>>;

const MOCK_COURSES: EducationClientProps["recentCourses"] = [
  {
    id: "course-zeta",
    name: "Distributed Systems",
    institution: "Zeta University",
    year: 2025,
    website: "https://zeta.example.edu",
    location: "San Francisco, CA",
    logoData: { url: "https://zeta.example.edu/logo.png", source: "direct" },
    type: "course",
  },
  {
    id: "course-alpha",
    name: "Compilers",
    institution: "Alpha Institute",
    year: 2024,
    website: "https://alpha.example.edu",
    location: "Boston, MA",
    logoData: { url: "https://alpha.example.edu/logo.png", source: "direct" },
    type: "course",
  },
];

describe("client ES2023 array method compatibility", () => {
  const mockUseSWRInfinite = vi.mocked(useSWRInfinite<PaginatedResponse<{ id: string }>>);
  let originalToSorted: PropertyDescriptor | undefined;
  let originalToReversed: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalToSorted = Object.getOwnPropertyDescriptor(Array.prototype, "toSorted");
    originalToReversed = Object.getOwnPropertyDescriptor(Array.prototype, "toReversed");

    Object.defineProperty(Array.prototype, "toSorted", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Array.prototype, "toReversed", {
      value: undefined,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    if (originalToSorted) {
      Object.defineProperty(Array.prototype, "toSorted", originalToSorted);
    } else {
      Reflect.deleteProperty(Array.prototype, "toSorted");
    }
    if (originalToReversed) {
      Object.defineProperty(Array.prototype, "toReversed", originalToReversed);
    } else {
      Reflect.deleteProperty(Array.prototype, "toReversed");
    }
  });

  it("renders sorted unique tags in ProjectTagsClient without toSorted", () => {
    render(<ProjectTagsClient />);

    const expectedTags = [
      "All",
      ...Array.from(new Set(projects.flatMap((project) => project.tags || []))).sort(),
    ];
    const renderedTagLabels = screen
      .getAllByRole("button")
      .filter((button) => expectedTags.includes(button.textContent ?? ""))
      .map((button) => button.textContent);

    expect(renderedTagLabels).toEqual(expectedTags);
  });

  it("sorts education entries in EducationClient without toSorted", () => {
    render(
      <GlobalWindowRegistryProvider>
        <EducationClient education={[]} recentCourses={MOCK_COURSES} recentCertifications={[]} />
      </GlobalWindowRegistryProvider>,
    );

    const rows = screen.getAllByRole("row").slice(1);
    expect(rows.map((row) => row.id)).toEqual(["course-alpha", "course-zeta"]);
  });

  it("canonicalizes multi-token category keys without toSorted", () => {
    expect(getCanonicalCategoryKey("zebra alpha")).toBe("alpha zebra");
  });

  it("reads the last non-null page in usePagination without toReversed or mutating SWR data", () => {
    const mockSetSize = vi.fn<BookmarkPagesResponse["setSize"]>();
    const pages: PaginatedResponse<{ id: string }>[] = [
      {
        data: [{ id: "bookmark-1" }],
        meta: {
          pagination: {
            page: 1,
            limit: 20,
            total: 80,
            totalPages: 4,
            hasNext: true,
            hasPrev: false,
          },
        },
      },
      {
        data: [{ id: "bookmark-2" }],
        meta: {
          pagination: {
            page: 2,
            limit: 20,
            total: 80,
            totalPages: 4,
            hasNext: false,
            hasPrev: true,
          },
        },
      },
    ];

    mockUseSWRInfinite.mockReturnValue({
      data: pages,
      error: undefined,
      size: 2,
      setSize: mockSetSize,
      mutate: vi.fn<() => Promise<undefined>>(),
      isValidating: false,
      isLoading: false,
    });

    const { result } = renderHook(() =>
      usePagination<{ id: string }>({ apiUrl: "/api/bookmarks" }),
    );

    act(() => {
      result.current.loadMore();
    });
    expect(mockSetSize).not.toHaveBeenCalled();

    act(() => {
      result.current.goToPage(4);
    });
    expect(mockSetSize).toHaveBeenCalledWith(4);
    expect(pages.map((page) => page.meta.pagination.page)).toEqual([1, 2]);
  });

  it("generates unique bookmark slugs without toSorted or mutating caller input", () => {
    const bookmarks = [
      { id: "b", url: "https://example.com/post" },
      { id: "a", url: "https://example.com/post" },
    ];

    expect(generateUniqueSlug("https://example.com/post", bookmarks, "b")).toMatch(/-2$/);
    expect(bookmarks.map((bookmark) => bookmark.id)).toEqual(["b", "a"]);
  });

  it("computes order-insensitive bookmark checksums without toSorted or mutating caller input", () => {
    const reverseOrder = [
      { id: "b", dateBookmarked: "2025-01-02T00:00:00.000Z" },
      { id: "a", dateBookmarked: "2025-01-01T00:00:00.000Z" },
    ] as const;
    const sortedOrder = [reverseOrder[1], reverseOrder[0]];

    expect(calculateBookmarksChecksum(reverseOrder)).toBe(calculateBookmarksChecksum(sortedOrder));
    expect(reverseOrder.map((bookmark) => bookmark.id)).toEqual(["b", "a"]);
  });
});
