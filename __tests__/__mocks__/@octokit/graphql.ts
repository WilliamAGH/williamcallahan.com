/**
 * @file Manual mock for the @octokit/graphql package.
 */
import { vi } from "vitest";
import type * as OctokitGraphql from "@octokit/graphql";

type Graphql = typeof OctokitGraphql.graphql;
export const graphql = vi.fn<(...args: Parameters<Graphql>) => Promise<unknown> | undefined>();
export default { graphql };
