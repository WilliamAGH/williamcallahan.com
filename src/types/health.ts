export interface DeepCheckResult {
  name: string;
  status: "ok" | "error";
  details: string;
  duration: number;
}

export interface DeploymentReadinessCheckResult {
  name: string;
  category: string;
  passed: boolean;
  message: string;
  severity: "critical" | "warning" | "info";
  details?: string[];
}

export interface CloudflareWorkerSystemMetrics {
  runtime: "cloudflare-workers";
  ts: number;
}

export interface NodeSystemMetrics {
  runtime: "nodejs";
  memory: {
    rss: number;
    heapTotal: number;
    heapUsed: number;
    external: number;
    arrayBuffers: number;
  };
  uptimeSeconds: number;
  cpuUsage: {
    user: number;
    system: number;
  };
  ts: number;
}

export type SystemMetrics = CloudflareWorkerSystemMetrics | NodeSystemMetrics;
