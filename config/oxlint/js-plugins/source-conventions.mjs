/**
 * Repository source rules with no native Oxlint equivalent.
 *
 *   - centralized-types: types and Zod schemas live in `src/types`
 *   - no-js-type-suppression: `typescript/ban-ts-comment` reads only TypeScript files, and
 *     `tsconfig.scripts.json` type-checks the JavaScript ones
 */

/** @typedef {NonNullable<Parameters<import("oxlint/plugins-dev").RuleTester["run"]>[1]["create"]>} CreateRule */

const centralizedTypes = {
  /** @param {Parameters<CreateRule>[0]} context @returns {ReturnType<CreateRule>} */
  create(context) {
    /** @param {Parameters<NonNullable<ReturnType<CreateRule>["TSTypeAliasDeclaration"]>>[0] | Parameters<NonNullable<ReturnType<CreateRule>["TSInterfaceDeclaration"]>>[0] | Parameters<NonNullable<ReturnType<CreateRule>["TSEnumDeclaration"]>>[0]} node */
    const reportType = (node) => {
      context.report({ node, message: "Declare types in src/types or in a declaration file." });
    };
    return {
      TSTypeAliasDeclaration: reportType,
      TSInterfaceDeclaration: reportType,
      TSEnumDeclaration: reportType,
      VariableDeclarator(node) {
        if (
          node.init?.type === "CallExpression" &&
          node.init.callee.type === "MemberExpression" &&
          node.init.callee.object.type === "Identifier" &&
          node.init.callee.object.name === "z"
        ) {
          context.report({ node, message: "Declare Zod schemas in src/types." });
        }
      },
      ImportDeclaration(node) {
        if (node.source.value === "zod") {
          context.report({ node, message: "Import Zod in src/types or in a declaration file." });
        }
      },
    };
  },
};

const noJsTypeSuppression = {
  /** @param {Parameters<CreateRule>[0]} context @returns {ReturnType<CreateRule>} */
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const directive = /^[\s/*]*@ts-(?:ignore|nocheck)\b/.exec(comment.value);
          if (directive) {
            context.report({ node: comment, message: "Fix the type error instead of hiding it." });
          }
        }
      },
    };
  },
};

export default {
  meta: { name: "source" },
  rules: {
    "centralized-types": centralizedTypes,
    "no-js-type-suppression": noJsTypeSuppression,
  },
};
