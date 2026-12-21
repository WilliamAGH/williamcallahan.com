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

export type CloudflareContextLookup =
  | { available: true; context: CloudflareContext }
  | { available: false };
