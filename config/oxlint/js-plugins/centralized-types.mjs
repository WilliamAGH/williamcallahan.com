function centralizedTypes(context) {
  const reportType = (node) => {
    context.report({ node, message: "Declare types in src/types or in a declaration file." });
  };
  return {
    TSTypeAliasDeclaration: reportType,
    TSInterfaceDeclaration: reportType,
    TSEnumDeclaration: reportType,
    VariableDeclarator(node) {
      if (node.init?.type === "CallExpression" && node.init.callee.object?.name === "z") {
        context.report({ node, message: "Declare Zod schemas in src/types." });
      }
    },
    ImportDeclaration(node) {
      if (node.source.value === "zod") {
        context.report({ node, message: "Import Zod in src/types or in a declaration file." });
      }
    },
  };
}

export default { rules: { "centralized-types": { create: centralizedTypes } } };
