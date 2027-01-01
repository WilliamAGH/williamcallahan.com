import type { CloudflareContext } from "@opennextjs/cloudflare";

export interface HyperdriveBinding {
  readonly connectionString: string;
}

declare global {
  interface CloudflareEnv {
    HYPERDRIVE?: HyperdriveBinding;
    AI_GATEWAY_VPC?: { fetch(request: Request): Promise<Response> };
    CLOUDFLARE_WORKER?: string;
    DEPLOYMENT_ENV?: string;
    NEXT_PUBLIC_SITE_URL?: string;
  }
}

export type CloudflareRequestProperties = { colo?: unknown };

export type CloudflareContextLookup =
  | {
      available: true;
      context: Omit<CloudflareContext<CloudflareRequestProperties, unknown>, "env"> & {
        env: Pick<
          CloudflareEnv,
          | "HYPERDRIVE"
          | "AI_GATEWAY_VPC"
          | "CLOUDFLARE_WORKER"
          | "DEPLOYMENT_ENV"
          | "NEXT_PUBLIC_SITE_URL"
        > & {
          ASSETS?: { fetch(request: Request): Promise<Response> };
        };
      };
    }
  | { available: false };
