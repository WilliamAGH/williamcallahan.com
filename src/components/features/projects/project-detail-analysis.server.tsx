import { io } from "next/cache";
import { getCachedAnalysis } from "@/lib/ai-analysis/reader.server";
import type { CachedAnalysis } from "@/types/ai-analysis";
import type { ProjectDetailProps } from "@/types/features/projects";
import type { ProjectAiAnalysisResponse } from "@/types/schemas/project-ai-analysis";
import { ProjectAiAnalysis } from "./project-ai-analysis.client";

/** Keep optional analysis reads and client interactions out of the static project shell. */
export async function ProjectDetailAnalysis({ project }: ProjectDetailProps) {
  await io();
  // undefined means the read failed; null means no analysis is stored yet
  let storedAnalysis: CachedAnalysis<ProjectAiAnalysisResponse> | null | undefined;
  try {
    storedAnalysis = await getCachedAnalysis("projects", project.id);
  } catch (error) {
    // RC1a: error logged; omitting the optional analysis block is the documented contract,
    // so a failed read never replaces the project page with the route error boundary
    console.error(`Error fetching project analysis for ${project.id}:`, error);
  }

  if (storedAnalysis === undefined) return null;

  return (
    <div data-testid="project-ai-analysis">
      <ProjectAiAnalysis project={project} initialAnalysis={storedAnalysis} defaultCollapsed />
    </div>
  );
}
