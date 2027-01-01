/**
 * Identifier naming convention, enforced by Oxlint's JS plugin runtime.
 *
 * Replaces `@typescript-eslint/naming-convention` from the retired `config/eslint.config.ts`:
 *   - variable  -> camelCase | UPPER_CASE | PascalCase
 *   - function  -> camelCase | PascalCase
 *   - typeLike  -> PascalCase
 */

const FORMATS = {
  camelCase: (name) => name[0] === name[0].toLowerCase() && !name.includes("_"),
  PascalCase: (name) => name[0] === name[0].toUpperCase() && !name.includes("_"),
  UPPER_CASE: (name) => name === name.toUpperCase(),
};

function matchesAny(name, formats) {
  const body = name.replace(/^_+/, "").replace(/_+$/, "");
  if (body === "") return true;
  return formats.some((format) => FORMATS[format](body));
}

function* bindings(pattern) {
  if (pattern === null || pattern === undefined) return;
  switch (pattern.type) {
    case "Identifier":
      yield pattern;
      return;
    case "ObjectPattern":
      for (const property of pattern.properties) {
        yield* bindings(property.type === "RestElement" ? property.argument : property.value);
      }
      return;
    case "ArrayPattern":
      for (const element of pattern.elements) yield* bindings(element);
      return;
    case "AssignmentPattern":
      yield* bindings(pattern.left);
      return;
    case "RestElement":
      yield* bindings(pattern.argument);
      return;
    case "TSParameterProperty":
      yield* bindings(pattern.parameter);
      break;
    default:
  }
}

const VARIABLE_FORMATS = ["camelCase", "UPPER_CASE", "PascalCase"];
const FUNCTION_FORMATS = ["camelCase", "PascalCase"];
const TYPE_FORMATS = ["PascalCase"];

const namingConvention = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Enforce variable, function, and typeLike identifier naming conventions.",
    },
  },
  create(context) {
    const check = (node, formats, label) => {
      if (!node?.name) return;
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
        if (node.id?.type !== "Identifier") return;
        for (const id of bindings(node.id)) {
          check(id, VARIABLE_FORMATS, "Variable");
        }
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
        if (node.id) check(node.id, TYPE_FORMATS, "Interface");
      },
      TSTypeAliasDeclaration(node) {
        if (node.id) check(node.id, TYPE_FORMATS, "Type Alias");
      },
      TSEnumDeclaration(node) {
        if (node.id) check(node.id, TYPE_FORMATS, "Enum");
      },
      TSTypeParameter(node) {
        if (node.name && typeof node.name === "object") {
          check(node.name, TYPE_FORMATS, "Type Parameter");
        }
      },
    };
  },
};

export default {
  meta: { name: "naming" },
  rules: { "naming-convention": namingConvention },
};
