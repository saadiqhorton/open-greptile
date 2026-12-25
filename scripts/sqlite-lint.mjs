const identifier = '(?:[\\w$]+|"[^"]+"|`[^`]+`|\\[[^\\]]+\\])';
const table = `${identifier}(?:\\s*\\.\\s*${identifier})?`;
const positionalInsert = new RegExp(
  `\\b(?:INSERT(?:\\s+OR\\s+\\w+)?|REPLACE)\\s+INTO\\s+(${table})\\s+(?:VALUES|SELECT|WITH|DEFAULT)\\b`,
  "i",
);

export default {
  meta: { name: "sqlite" },
  rules: {
    "insert-columns": {
      create(context) {
        function check(node, text) {
          if (typeof text !== "string") return;
          const match = positionalInsert.exec(text);
          if (!match) return;
          context.report({
            node,
            message: "List the destination columns after {{table}}, as in INSERT INTO {{table}} (column_name) VALUES (...). Existing SQLite databases can have extra columns.",
            data: { table: match[1] },
          });
        }

        return {
          Literal(node) {
            check(node, node.value);
          },
          TemplateElement(node) {
            check(node, node.value.cooked);
          },
        };
      },
    },
  },
};
