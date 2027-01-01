/**
 * Identifier naming convention, enforced by Oxlint's JS plugin runtime.
 *
 * Replaces `@typescript-eslint/naming-convention` from the retired `config/eslint.config.ts`:
 *   - variable  -> camelCase | UPPER_CASE | PascalCase
 *   - function  -> camelCase | PascalCase
 *   - typeLike  -> PascalCase
 */

/** @typedef {NonNullable<Parameters<import("oxlint/plugins-dev").RuleTester["run"]>[1]["create"]>} CreateRule */
/** @typedef {NonNullable<Parameters<NonNullable<ReturnType<CreateRule>["FunctionDeclaration"]>>[0]["id"]>} Identifier */
/** @typedef {keyof typeof FORMATS} Format */

const FORMATS = {
  /** @param {string} name */
  camelCase: (name) => name.charAt(0) === name.charAt(0).toLowerCase() && !name.includes("_"),
  /** @param {string} name */
  PascalCase: (name) => name.charAt(0) === name.charAt(0).toUpperCase() && !name.includes("_"),
  /** @param {string} name */
  UPPER_CASE: (name) => name === name.toUpperCase(),
};

/** @param {string} name @param {readonly Format[]} formats */
function matchesAny(name, formats) {
  const body = name.replace(/^_+/, "").replace(/_+$/, "");
  if (body === "") return true;
  return formats.some((format) => FORMATS[format](body));
}

/** @type {readonly Format[]} */
const VARIABLE_FORMATS = ["camelCase", "UPPER_CASE", "PascalCase"];
/** @type {readonly Format[]} */
const FUNCTION_FORMATS = ["camelCase", "PascalCase"];
/** @type {readonly Format[]} */
const TYPE_FORMATS = ["PascalCase"];

const namingConvention = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Enforce variable, function, and typeLike identifier naming conventions.",
    },
  },
  /** @param {Parameters<CreateRule>[0]} context @returns {ReturnType<CreateRule>} */
  create(context) {
    /** @param {Identifier} node @param {readonly Format[]} formats @param {string} label */
    const check = (node, formats, label) => {
      if (!node.name) return;
      if (!matchesAny(node.name, formats)) {
        context.report({
          node,
          message: `${label} name \`${node.name}\` must match one of the following formats: ${formats.join(", ")}`,
        });
      }
    };

    return {
      VariableDeclarator(node) {
        // Destructured object keys belong to the producer shape.
        if (node.id.type === "Identifier") check(node.id, VARIABLE_FORMATS, "Variable");
      },
      FunctionDeclaration(node) {
        if (node.id) check(node.id, FUNCTION_FORMATS, "Function");
      },
      FunctionExpression(node) {
        if (node.id) check(node.id, FUNCTION_FORMATS, "Function");
      },
      ClassDeclaration(node) {
        if (node.id) check(node.id, TYPE_FORMATS, "Class");
      },
      ClassExpression(node) {
        if (node.id) check(node.id, TYPE_FORMATS, "Class");
      },
      TSInterfaceDeclaration(node) {
        check(node.id, TYPE_FORMATS, "Interface");
      },
      TSTypeAliasDeclaration(node) {
        check(node.id, TYPE_FORMATS, "Type Alias");
      },
      TSEnumDeclaration(node) {
        check(node.id, TYPE_FORMATS, "Enum");
      },
      TSTypeParameter(node) {
        check(node.name, TYPE_FORMATS, "Type Parameter");
      },
    };
  },
};

export default {
  meta: { name: "naming" },
  rules: { "naming-convention": namingConvention },
};
