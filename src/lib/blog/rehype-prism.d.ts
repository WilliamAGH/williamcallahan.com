declare module "@mapbox/rehype-prism" {
  function rehypePrism(options?: {
    alias?: Record<string, string | string[]> | undefined;
    ignoreMissing?: boolean | undefined;
  }): (tree: ReturnType<ReturnType<typeof import("rehype-raw").default>>) => void;

  export = rehypePrism;
}
