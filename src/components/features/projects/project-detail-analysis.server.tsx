import { io } from "next/cache";
import { getCachedAnalysis } from "@/lib/ai-analysis/reader.server";
import type { ProjectDetailProps } from "@/types/features/projects";
import { ProjectAiAnalysis } from "./project-ai-analysis.client";

/** Keep optional analysis reads and client interactions out of the static project shell. */
export async function ProjectDetailAnalysis({ project }: ProjectDetailProps) {
  await io();
  let cachedAnalysis: Parameters<typeof ProjectAiAnalysis>[0]["initialAnalysis"];
  try {
    cachedAnalysis = await getCachedAnalysis("projects", project.id);
  } catch (error) {
    // RC1a: error logged; omitting the optional analysis block is the documented contract,
    // so a failed read never replaces the project page with the route error boundary
    console.error(`Error fetching project analysis for ${project.id}:`, error);
    return null;
  }

  return <ProjectAiAnalysis project={project} initialAnalysis={cachedAnalysis} defaultCollapsed />;
}
