/**
 * Type definitions for lint progress tracking
 */

import { z } from "zod/v4";

export const lintHistorySchema = z.array(z.unknown());
export const previousCountsSchema = z.object({
  totalIssues: z.unknown().optional(),
  errors: z.unknown().optional(),
  warnings: z.unknown().optional(),
});

export interface LintStats {
  timestamp: string;
  totalIssues: number;
  errors: number;
  warnings: number;
  byRule: Record<string, number>;
  byFile: Record<string, number>;
}
