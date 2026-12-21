/**
 * Form and Input Component Types
 *
 * SCOPE: Types for form elements, links, and other input controls.
 */
import type { ReactNode, HTMLAttributes } from "react";

export interface ExternalLinkProps extends HTMLAttributes<HTMLAnchorElement> {
  /** Link URL */
  href?: string | null;
  /** Link text or content */
  children: ReactNode;
  /** Whether to show external link icon */
  showIcon?: boolean;
  /** Custom icon component */
  icon?: ReactNode;
}
