import { describe, expect, it } from "vitest";
import { compileBlogMdxModule } from "@/lib/blog/mdx-compiler";

describe("compileBlogMdxModule", () => {
  it("compiles blog MDX to a static client ES module without dynamic code generation", async () => {
    const source = [
      "# Hello Workers",
      "",
      "<BackgroundInfo><p>Context block</p></BackgroundInfo>",
      "",
      "```cmd",
      "echo ok",
      "```",
    ].join("\n");

    const compiled = await compileBlogMdxModule(source);

    expect(compiled.startsWith('"use client";\n')).toBe(true);
    expect(compiled).toContain("export default function MDXContent");
    expect(compiled).toContain("@mdx-js/react");
    expect(compiled).toContain("language-batch");
    expect(compiled).not.toContain("Reflect.construct");
    expect(compiled).not.toContain("new Function");
  });
});
