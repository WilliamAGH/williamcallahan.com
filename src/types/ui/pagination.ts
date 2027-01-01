/**
 * Pagination Component Types
 *
 * SCOPE: Types for pagination controls.
 */

/**
 * Comprehensive pagination control props with loading states and customization options
 */
export interface PaginationControlProps {
  /** Current page number (1-indexed) */
  currentPage?: number;
  /** Total number of pages */
  totalPages?: number;
  /** Total number of items across all pages */
  totalItems?: number;
  /** Number of items per page */
  itemsPerPage?: number;
  /** Callback when page changes */
  onPageChange?: (page: number) => void;
  /** Whether pagination is currently loading */
  isLoading?: boolean;
  /** Whether pagination is disabled */
  disabled?: boolean;
  /** Whether to show first/last page buttons */
  showFirstLast?: boolean;
  /** Whether to show page information text */
  showPageInfo?: boolean | undefined;
  /** Maximum number of visible page buttons */
  maxVisiblePages?: number;
  /** Custom CSS classes */
  className?: string;
}

export interface PaginationControlUrlProps extends PaginationControlProps {
  /** Explicit link builder; bypasses current-query hooks for server-rendered links */
  getPageHref?: ((page: number) => string) | undefined;
  /** Base URL for page links */
  baseUrl?: string;
  /** URL parameter name for page number */
  pageParam?: string;
}

// PaginationMeta and PaginatedResponse are defined centrally in types/lib.ts

// Options for the generic usePagination hook
export interface UsePaginationOptions<T> {
  apiUrl: string;
  limit?: number;
  initialData?: T[];
  initialPage?: number | undefined;
  initialTotalPages?: number | undefined;
  initialTotalCount?: number | undefined;
  queryParams?: Record<string, string | number>;
}

// The return value of the generic usePagination hook
export interface UsePaginationReturn<T> {
  items: T[];
  currentPage: number;
  totalPages: number;
  totalItems: number;
  isLoading: boolean;
  isLoadingMore: boolean;
  hasMore: boolean;
  error: Error | undefined;
  loadMore: () => void;
  goToPage: (page: number) => void;
  mutate: () => void;
}
