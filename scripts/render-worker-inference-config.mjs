import { readFileSync, writeFileSync } from "node:fs";
import { jsonrepair } from "jsonrepair";
import { z } from "zod/v4";

const deploymentEnv = z.enum(["dev", "production"]).parse(process.env.WRANGLER_ENV);
const serviceId = z.uuid().parse(process.env.AI_GATEWAY_VPC_SERVICE_ID);
const source = "wrangler.jsonc";
/** @type {unknown} */
const rawConfig = JSON.parse(jsonrepair(readFileSync(source, "utf8")));

const binding = z.looseObject({ binding: z.string() });
const environment = z.looseObject({ vpc_services: z.array(binding).optional() });
const config = z
  .looseObject({ env: z.looseObject({ dev: environment, production: environment }) })
  .parse(rawConfig);
const target = config.env[deploymentEnv];
const vpcServices = target.vpc_services ?? [];
if (vpcServices.some((service) => service.binding === "AI_GATEWAY_VPC")) {
  throw new Error("The inference binding must be supplied by deployment configuration only.");
}

target.vpc_services = [
  ...vpcServices,
  { binding: "AI_GATEWAY_VPC", service_id: serviceId, remote: true },
];
writeFileSync(".wrangler-deploy.json", `${JSON.stringify(config)}\n`, { flag: "wx", mode: 0o600 });
